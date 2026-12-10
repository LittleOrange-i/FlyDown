/** IPC 类型化封装 */
import type {
  AppSettings, CreateTaskOptions, DeepPartial, HfDownloadRequest, HfSearchResult, HfSortKey,
  IpcChannels, MediaItem, MsDownloadRequest, MsFacets, MsRepoInfo, MsSearchResult, MsSortKey,
  PushChannel, PushEvents, TaskListFilter, TaskRecord, TaskProgress
} from '../../electron/shared/types'

type Bridge = Window['flydown']

const b: Bridge = window.flydown

export const api = {
  // task
  // 注意：payload 需与主进程 IpcChannels 定义一致，直接传参，不能再包一层
  createTask: (payload: CreateTaskOptions) => b.invoke('task:create', payload),
  listTasks: (payload: TaskListFilter = {}) =>
    b.invoke('task:list', payload) as Promise<TaskRecord[]>,
  taskDetail: (id: string) =>
    b.invoke('task:detail', { id }) as Promise<IpcChannels['task:detail']['result']>,
  pauseTask: (id: string) => b.invoke('task:pause', { id }),
  resumeTask: (id: string) => b.invoke('task:resume', { id }),
  cancelTask: (id: string) => b.invoke('task:cancel', { id }),
  deleteTasks: (ids: string[], keepFile: boolean) => b.invoke('task:delete', { ids, keepFile }),
  findInvalidTasks: () => b.invoke('task:findInvalid', null) as Promise<string[]>,
  restartTask: (id: string) => b.invoke('task:restart', { id }),
  // ids 为空表示作用于全部任务
  pauseAll: (ids?: string[]) => b.invoke('task:pauseAll', ids?.length ? { ids } : null),
  resumeAll: (ids?: string[]) => b.invoke('task:resumeAll', ids?.length ? { ids } : null),
  updateTask: (
    id: string,
    patch: Partial<Pick<TaskRecord, 'filename' | 'savePath' | 'priority' | 'speedLimitKB'>>
  ) => b.invoke('task:update', { id, patch }),
  // settings
  getSettings: () => b.invoke('settings:get', null) as Promise<AppSettings>,
  setSettings: (patch: DeepPartial<AppSettings>) =>
    b.invoke('settings:set', { patch }) as Promise<AppSettings>,
  exportSettings: (path: string) => b.invoke('settings:export', { path }),
  importSettings: (path: string) =>
    b.invoke('settings:import', { path }) as Promise<AppSettings | null>,
  // dialogs & shell
  pickDir: (def?: string) => b.invoke('dialog:pickDir', { default: def }) as Promise<string | null>,
  saveFileDialog: (defaultName?: string) =>
    b.invoke('dialog:saveFile', { defaultName }) as Promise<string | null>,
  openPath: (path: string) => b.invoke('shell:openPath', { path }),
  showInFolder: (path: string) => b.invoke('shell:showItemInFolder', { path }),
  openExternal: (url: string) => b.invoke('shell:openExternal', { url }),
  // app
  appInfo: () => b.invoke('app:info', null) as Promise<IpcChannels['app:info']['result']>,
  quitApp: () => b.invoke('app:quit', null),
  // media
  listMedia: () => b.invoke('media:list', null) as Promise<MediaItem[]>,
  clearMedia: () => b.invoke('media:clear', null),
  downloadMedia: (id: string) => b.invoke('media:download', { id }),
  // capture
  captureStatus: () => b.invoke('capture:status', null) as Promise<{ listening: boolean; port: number; clients: number }>,
  // "弹窗确认接管"的答复：accepted=false 时浏览器原生下载继续
  confirmCapture: (reqId: string, accepted: boolean) =>
    b.invoke('capture:confirm', { reqId, accepted }) as Promise<boolean>,
  // modelscope（魔搭社区）
  msSearch: (payload: { keyword: string; page?: number; pageSize?: number; sort?: MsSortKey; criteria?: import('../../electron/shared/types').MsCriterion[] }) =>
    b.invoke('ms:search', payload) as Promise<MsSearchResult>,
  msFiles: (namespace: string, name: string) =>
    b.invoke('ms:files', { namespace, name }) as Promise<MsRepoInfo>,
  msDownload: (payload: MsDownloadRequest) =>
    b.invoke('ms:download', payload) as Promise<{ ids: string[]; skipped: string[] }>,
  msFacets: () => b.invoke('ms:facets', null) as Promise<MsFacets>,
  msOrgs: (payload: { page?: number; pageSize?: number; keyword?: string }) =>
    b.invoke('ms:orgs', payload) as Promise<import('../../electron/shared/types').MsOrgsResult>,
  // hfmirror（HF-Mirror，HuggingFace 镜像）
  hfSearch: (payload: { keyword: string; page?: number; pageSize?: number; sort?: HfSortKey }) =>
    b.invoke('hf:search', payload) as Promise<HfSearchResult>,
  hfFiles: (repoId: string) => b.invoke('hf:files', { repoId }) as Promise<MsRepoInfo>,
  hfDownload: (payload: HfDownloadRequest) =>
    b.invoke('hf:download', payload) as Promise<{ ids: string[]; skipped: string[] }>,
  hfLogin: () => b.invoke('hf:login', null) as Promise<{ token: string } | null>,
  // push 订阅
  on: <K extends PushChannel>(channel: K, cb: (payload: PushEvents[K]) => void) => b.on(channel, cb as never)
}

export type { TaskProgress }
