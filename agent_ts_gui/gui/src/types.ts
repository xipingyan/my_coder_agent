// Shared types for the Electron <-> Python backend protocol.

export interface AgentEvent {
  event: string;
  agent_id: string;
  data: Record<string, any>;
  ts: number;
}

export interface ReplyMsg {
  id: number;
  result?: any;
  error?: string;
}

export interface Api {
  getBackendUrl: () => Promise<string | null>;
  getBackendRoot: () => Promise<string | null>;
  getAppVersion: () => Promise<string>;
  onBackendUrl: (cb: (url: string) => void) => void;
  onBackendExit: (cb: (code: number | null) => void) => void;
  send: (payload: object) => Promise<void>;
  onReply: (cb: (msg: ReplyMsg) => void) => void;
  onEvent: (cb: (ev: AgentEvent) => void) => void;
  pickDirectory: () => Promise<string | null>;
  pickFiles: () => Promise<string[]>;
  pickImages: () => Promise<string[]>;
  readImage: (p: string) => Promise<{ dataUrl?: string; name?: string; error?: string }>;
  readFile: (p: string) => Promise<{ content?: string; error?: string }>;
  getLastProject: () => Promise<string | null>;
  setLastProject: (p: string) => Promise<void>;
  restartBackend: (root: string | null) => Promise<void>;
  getConnection: () => Promise<Connection>;
  getConnMode: () => Promise<"local" | "remote">;
  setConnection: (c: Connection & { root?: string | null }) => Promise<{ ok: boolean; reconnected?: boolean; url?: string; error?: string }>;
  getGuiSettings: () => Promise<GuiSettings>;
  saveGuiSettings: (patch: Record<string, any>) => Promise<void>;
  winMinimize: () => Promise<void>;
  winToggleMaximize: () => Promise<boolean>;
  winIsMaximized: () => Promise<boolean>;
  winClose: () => Promise<void>;
  openExternal: (url: string) => void;
  clipboardWrite: (text: string) => Promise<void>;
  clipboardRead: () => Promise<string>;
}

export interface Connection {
  mode: "local" | "remote";
  host: string;
  port: number;
  token: string;
}

// GUI-local settings persisted in ~/.coder_agent/config_settings_remote_server.json
export interface GuiSettings {
  host_history?: { host: string; port: number }[];
  model_history?: Record<string, string[]>;
  base_url_history?: string[];
  api_key_history?: string[];
  theme?: string;
}

declare global {
  interface Window {
    api: Api;
  }
}

export {};
