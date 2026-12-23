# my_coder_agent
本地搭建agent+本次模型。

# How to setup

```
python3 -m venv vllm-env
source vllm-env/bin/activate

# 安装 vLLM (AWQ 量化支持已内置在 vLLM 中，直接安装即可)
uv pip install vllm

<!-- OLLAMA -->
curl -fsSL https://ollama.com/install.sh | sh
```

# One click start sever

#### OLLAMA for unsloth/Qwen3.8-27B-GGUF/Qwen3.8-27B-UD-Q4_K_XL.gguf

```
manage_ollma.sh start
manage_ollma.sh stop
```

#### Strata + unsloth/Qwen4-35B-A3B-GGUF UD-IQ3_XXS (推荐)

不要自己离线下载模型，下面脚本setup会自己下载，当前选择的是：UD-IQ3_XXS
```
git clone https://github.com/Niko1221/Strata.git
cd Strata
./setup.sh

manage_strata.sh start 0
manage_strata.sh stop
```

# Agent现在只推荐使用my_coder_agent

config:

| 配置项	| 值 |
--------------------------------------------------------
| API Provider | OpenAI Compatible（⚠️ 千万不要选 Ollama） | 
| Base URL	   | http://192.168.1.25:8000/v1 | 
| API Key		   | EMPTY | 
| Model ID		 | qwen3.8-27b | 
| Model Context Window | 40960（和 Continue 一致） | 
| Request Timeout	     | 30000 | 