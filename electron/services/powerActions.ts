/** 下载完成后的系统动作：关机 / 睡眠 / 退出（跨平台命令封装） */
import { exec } from 'node:child_process'
import { createLogger } from './logger'

const log = createLogger('power')

export function systemShutdown(): void {
  log.info('executing shutdown...')
  if (process.platform === 'win32') {
    // 60 秒缓冲，可用 `shutdown /a` 取消
    exec('shutdown /s /t 60')
  } else if (process.platform === 'darwin') {
    exec(`osascript -e 'tell app "System Events" to shut down'`)
  } else {
    exec('systemctl poweroff || shutdown -h now')
  }
}

export function systemSleep(): void {
  log.info('executing sleep...')
  if (process.platform === 'win32') {
    // 休眠未开启时此命令即为睡眠
    exec('rundll32.exe powrprof.dll,SetSuspendState 0,1,0')
  } else if (process.platform === 'darwin') {
    exec(`osascript -e 'tell app "System Events" to sleep'`)
  } else {
    exec('systemctl suspend')
  }
}
