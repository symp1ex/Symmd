import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app/App'
import { native, type LogColors } from './bridge/native'
import { configureLogColors } from './editor/monaco'
import './styles/app.css'
import './styles/preview.css'

const bridgeMethods = [
  'ReportRuntimeEvent', 'GetVersion', 'GetInitialFile', 'OpenFile', 'ReadFile', 'OpenLog', 'ReadLog', 'ReadLogBefore', 'StatLog', 'FindLog', 'PollLogSearch', 'CancelLogSearch', 'CountLogMatches', 'PollLogCount', 'CancelLogCount', 'CloseLog', 'SaveFile', 'SaveFileAs',
  'CheckFile', 'ResolveResource', 'OpenLink', 'ConfirmDiscard', 'ConfirmReload',
  'SaveLinkAs', 'ShowContextMenu',
  'GetPreferences', 'GetLogColors', 'SavePreferences', 'CheckApplicationUpdate', 'InstallApplicationUpdate', 'SetDirty', 'WindowMinimize',
  'WindowToggleMaximize', 'WindowClose', 'WindowDrag', 'WindowResize', 'CloseAfterSave',
] as const

const report = (kind: string, detail: string) => {
  if (typeof window.ReportRuntimeEvent === 'function') {
    void window.ReportRuntimeEvent(kind, detail).catch(() => undefined)
  }
}

async function bootstrap() {
  const missing = bridgeMethods.filter((name) => typeof window[name] !== 'function')
  if (missing.length) report('bridge-missing', missing.join(', '))
  const root = document.getElementById('root')
  if (!root) throw new Error('Frontend root element is missing')
  let colors: LogColors | undefined
  try {
    colors = await native.getLogColors()
  } catch (error) {
    report('frontend-error', `Could not load log colors: ${error instanceof Error ? error.message : String(error)}`)
  }
  configureLogColors(colors)
  createRoot(root).render(<StrictMode><App logColors={colors} /></StrictMode>)
  report('frontend-bootstrap-scheduled', window.location.href)
}

void bootstrap().catch((error: unknown) => {
  const message = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)
  report('bootstrap-error', message)
  document.body.textContent = `Symmd frontend failed to start: ${message}`
})
