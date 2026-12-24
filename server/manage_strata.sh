#!/bin/bash

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"

# ==================== 用户配置区 ====================
STRATA_DIR="${STRATA_DIR:-${SCRIPT_DIR}/Strata}"

FAMILY="qwen4-35b-a3b"
#MODEL="UD-IQ3_XXS"
MODEL="UD-Q4_K_XL"
CONTEXT="256k"             # 可选: 64k / 128k / 256k
PORT="8090"
VISION="on"               # 纯文本/写代码关闭视觉，省显存
NO_API_KEY="true"          # true: 无需 API Key，方便本地 Agent 直连；false: 启用鉴权

# 临时路径配置
export LOCAL_TMP="${SCRIPT_DIR}/tmp"
mkdir -p "${LOCAL_TMP}"
export TMPDIR="${LOCAL_TMP}"

LOG_FILE="${SCRIPT_DIR}/strata_qwen4.log"

# --- GPU 选择 ---
# 用法: $0 start [gpu_id]，或 GPU_ID=1 $0 start；默认 0（与 nvidia-smi 一致）
GPU_ID="${2:-${GPU_ID:-0}}"
if ! [[ "$GPU_ID" =~ ^[0-9]+(,[0-9]+)*$ ]]; then
    echo "[!] 无效的 GPU id: $GPU_ID"
    exit 1
fi
# 注意：Strata 引擎无视 CUDA_VISIBLE_DEVICES（实测：导出 0 仍打开 sm_86 的 3090），
# 选卡必须用 Strata 自己的 --gpu 参数（编号与 nvidia-smi 一致），见下方 ARGS。
export CUDA_DEVICE_ORDER=PCI_BUS_ID

get_gpu_names() {
    local id names="" n
    for id in ${GPU_ID//,/ }; do
        n=$(nvidia-smi --query-gpu=name --format=csv,noheader -i "$id" 2>/dev/null | head -n1)
        names+="${names:+, }${n:-未知}"
    done
    printf '%s\n' "$names"
}
GPU_NAME="$(get_gpu_names)"

# ==================== 本机 IP 自动探测 ====================
# 手动覆盖（可选）：
#   export STRATA_BIND_IP="192.168.1.25"   # 局域网访问（自动开启 --access lan）
#   export STRATA_BIND_IP="127.0.0.1"      # 仅本机访问（自动使用 --access local）
# 指定优先网卡（可选）：export STRATA_PREFER_IFACE="eth0"
get_host_ip() {
    local ip iface

    if [ -n "${STRATA_BIND_IP:-}" ]; then
        printf '%s\n' "$STRATA_BIND_IP"
        return 0
    fi

    if [ -n "${STRATA_PREFER_IFACE:-}" ] && command -v ip >/dev/null 2>&1; then
        ip=$(ip -4 -o addr show dev "$STRATA_PREFER_IFACE" scope global 2>/dev/null \
             | awk '{a=$4; sub(/\/.*/,"",a); print a; exit}')
        [ -n "$ip" ] && { printf '%s\n' "$ip"; return 0; }
    fi

    if command -v ip >/dev/null 2>&1; then
        ip=$(ip -4 route get 1.1.1.1 2>/dev/null \
             | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')
        case "$ip" in
            ""|127.*|0.0.0.0|169.254.*) ;;
            *) printf '%s\n' "$ip"; return 0 ;;
        esac
    fi

    if command -v ip >/dev/null 2>&1; then
        while read -r iface ip; do
            case "$iface" in
                docker*|veth*|br-*|virbr*|cni*|flannel*|tun*|tap*|kube*) continue ;;
            esac
            case "$ip" in
                ""|127.*|169.254.*) continue ;;
            esac
            printf '%s\n' "$ip"
            return 0
        done < <(ip -4 -o addr show scope global 2>/dev/null | awk '{a=$4; sub(/\/.*/,"",a); print $2, a}')
    fi

    if command -v hostname >/dev/null 2>&1; then
        for ip in $(hostname -I 2>/dev/null); do
            case "$ip" in
                ""|127.*|169.254.*) continue ;;
            esac
            printf '%s\n' "$ip"
            return 0
        done
    fi

    printf '127.0.0.1\n'
}

ServerIP="$(get_host_ip)"
if [ "$ServerIP" = "127.0.0.1" ]; then
    ACCESS_MODE="local"
else
    ACCESS_MODE="lan"
fi

# ==================== 定位 Strata 私有 Python 环境 ====================
resolve_strata_python() {
    if [ -x "${STRATA_DIR}/terminal/python/bin/python3" ]; then
        printf '%s\n' "${STRATA_DIR}/terminal/python/bin/python3"
    elif [ -x "${STRATA_DIR}/terminal/.venv/bin/python" ]; then
        printf '%s\n' "${STRATA_DIR}/terminal/.venv/bin/python"
    else
        return 1
    fi
}

run_strata() {
    local py
    py="$(resolve_strata_python)" || {
        echo "[!] 未找到 Strata 虚拟环境，请先在 ${STRATA_DIR} 运行 ./setup.sh --setup"
        exit 1
    }
    (
        cd "${STRATA_DIR}" || exit 1
        unset PYTHONHOME PYTHONPATH
        export PYTHONNOUSERSITE=1
        # terminal/bin/strata 是 sh 启动器（内部再 exec 到 strata.py），不能直接用 python 执行；
        # 用官方支持的 STRATA_PYTHON 变量把解释器锁定为找到的 venv。
        export STRATA_PYTHON="$py"
        sh ./terminal/bin/strata "$@"
    )
}

# ==================== 状态检测与等待 ====================
is_running() {
    curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/v1/models" >/dev/null 2>&1
}

wait_for_server() {
    echo "[+] 等待 Strata API 服务就绪（首次加载模型可能需要 1~3 分钟）..."
    for i in $(seq 1 600); do
        if is_running; then
            echo "[✓] Strata API 服务就绪！"
            return 0
        fi
        sleep 1
    done
    echo "[!] 错误：服务未能在 600 秒内响应，请检查日志: $LOG_FILE 或运行: $0 log"
    return 1
}

# ==================== 主命令逻辑 ====================
case "$1" in
    start)
        if is_running; then
            echo "[!] Strata 服务已经在端口 ${PORT} 上运行中。"
            echo "[+] 访问地址: http://${ServerIP}:${PORT}/v1"
            exit 0
        fi

        if ss -tlnp 2>/dev/null | grep -q ":${PORT} " || netstat -tlnp 2>/dev/null | grep -q ":${PORT} "; then
            echo "[!] 端口 ${PORT} 已被其他进程占用，请先排查。"
            exit 1
        fi

        ARGS=(
            launch
            --family "$FAMILY"
            --model "$MODEL"
            --context "$CONTEXT"
            --vision "$VISION"
            --gpu "$GPU_ID"
            --access "$ACCESS_MODE"
            --port "$PORT"
            --yes
            --no-tui
        )
        [ "$NO_API_KEY" = "true" ] && ARGS+=(--no-api-key)

        echo "[+] 正在后台启动 Strata (--gpu ${GPU_ID}, 设备: ${GPU_NAME})..."
        echo "[+] 模型    : ${FAMILY} / ${MODEL} (context=${CONTEXT}, vision=${VISION})"
        echo "[+] 网络模式: ${ACCESS_MODE} -> http://${ServerIP}:${PORT}/v1"
        echo "[+] 启动日志: ${LOG_FILE}"

        STRATA_PY="$(resolve_strata_python)" || {
            echo "[!] 未找到 Strata 虚拟环境，请先在 ${STRATA_DIR} 运行 ./setup.sh --setup"
            exit 1
        }
        # 与 run_strata 相同：通过官方 sh 启动器 + STRATA_PYTHON 拉起 CLI
        nohup bash -c '
            cd "$1" || exit 1
            unset PYTHONHOME PYTHONPATH
            export PYTHONNOUSERSITE=1
            export STRATA_PYTHON="$2"
            exec sh ./terminal/bin/strata "${@:3}"
        ' _ "${STRATA_DIR}" "${STRATA_PY}" "${ARGS[@]}" > "$LOG_FILE" 2>&1 &

        if ! wait_for_server; then
            exit 1
        fi

        echo "[✓] Strata 服务运行中: http://${ServerIP}:${PORT}/v1"
        ;;

    stop)
        echo "[-] 正在停止 Strata 服务..."
        run_strata launch --stop || true
        sleep 2
        if is_running; then
            echo "[!] 端口 ${PORT} 仍有响应，请检查残留进程（ss -tlnp | grep ${PORT}）。"
            exit 1
        fi
        echo "[✓] 服务已停止，显存已释放。"
        ;;

    restart)
        "$0" stop
        sleep 2
        "$0" start "$GPU_ID"
        ;;

    status)
        if is_running; then
            echo "[✓] Strata API 正在运行: http://${ServerIP}:${PORT}/v1"
            echo "--- /v1/models ---"
            curl -s "http://127.0.0.1:${PORT}/v1/models"
            echo ""
        else
            echo "[!] Strata 服务未运行（端口 ${PORT} 无响应）。"
        fi
        echo "--- strata launch --status ---"
        run_strata launch --status || true
        ;;

    log)
        echo "[+] 追踪启动日志 (${LOG_FILE})，按 Ctrl+C 退出："
        tail -f "$LOG_FILE"
        ;;

    *)
        echo "使用方法: $0 {start|stop|restart|status|log} [gpu_id]  (默认 gpu_id=0)"
        echo "可选环境变量:"
        echo "  STRATA_BIND_IP=192.168.1.25   # 指定对外展示 IP（非 127.0.0.1 时自动开启 --access lan）"
        echo "  STRATA_PREFER_IFACE=eth0      # 指定优先探测的网卡"
        exit 1
        ;;
esac
