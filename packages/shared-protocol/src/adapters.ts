export interface WorkspaceFile {
  /** Workspace-relative POSIX path, e.g. "Notes/Project.md" */
  path: string;
  /** Filename without extension */
  basename: string;
  /** File extension without leading dot, e.g. "md" */
  extension: string;
  /** Last modified timestamp in epoch milliseconds */
  mtimeMs: number;
  /** File size in bytes */
  size: number;
}

export type FrontmatterMutator = (frontmatter: Record<string, unknown>) => void;

export interface WorkspaceAdapter {
  getBasePath(): string;
  getWorkspaceId(): string;
  listMarkdownFiles(): Promise<WorkspaceFile[]>;
  getFileByPath(relPath: string): Promise<WorkspaceFile | null>;
  readText(relPath: string): Promise<string>;
  writeText(relPath: string, content: string): Promise<void>;
  ensureDir(relDir: string): Promise<void>;
  resolveOneHopLinks(relPath: string, maxLinks?: number): Promise<WorkspaceFile[]>;
  updateFrontmatter(relPath: string, mutator: FrontmatterMutator): Promise<void>;
  readBinary?(relPath: string): Promise<Uint8Array>;
  writeBinary?(relPath: string, data: Uint8Array): Promise<void>;
  exists?(relPath: string): Promise<boolean>;
  deleteFile?(relPath: string): Promise<void>;
}

export interface HttpRequestOptions {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  proxyUrl?: string;
}

export interface HttpResponseData {
  status: number;
  json: unknown;
  text: string;
  headers?: Record<string, string>;
}

export interface HttpAdapter {
  request(opts: HttpRequestOptions): Promise<HttpResponseData>;
}

export type NoticeLevel = 'info' | 'success' | 'warn' | 'error';

export interface NoticePayload {
  id?: string;
  workspaceId?: string;
  level: NoticeLevel;
  title: string;
  message: string;
  durationMs?: number;
  desktop?: boolean;
  sound?: boolean;
  tag?: string;
  createdAt?: string;
}

export interface NotifierAdapter {
  notify(payload: NoticePayload): void | Promise<void>;
}
