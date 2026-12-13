import 'monaco-editor/esm/vs/editor/editor.all'
import { editor, languages } from 'monaco-editor/esm/vs/editor/editor.api'
import 'monaco-editor/esm/vs/basic-languages/monaco.contribution'
import 'monaco-editor/esm/vs/language/json/monaco.contribution'
import { conf as batConfiguration, language as batLanguage } from 'monaco-editor/esm/vs/basic-languages/bat/bat'
import { conf as powershellConfiguration, language as powershellLanguage } from 'monaco-editor/esm/vs/basic-languages/powershell/powershell'
import type { LogColors, LogTokenColors } from '../bridge/native'
import { resolveRegisteredLanguageID } from './languages'
import { logLanguage } from './logLanguage'

export * from 'monaco-editor/esm/vs/editor/editor.api'

// JSON is a rich Monaco contribution and registers its tokenizer on first language encounter.
const jsonActivationModel = editor.createModel('', 'json')
jsonActivationModel.dispose()

// These preview languages are loaded eagerly because their contribution modules
// otherwise defer tokenizer creation until the first asynchronous encounter.
languages.setLanguageConfiguration('bat', batConfiguration)
languages.setMonarchTokensProvider('bat', {
  ...batLanguage,
  tokenizer: {
    ...batLanguage.tokenizer,
    root: [
      [
        /^(\s*@?)(?!(?:call|defined|echo|endlocal|errorlevel|exist|for|goto|if|not|pause|popd|pushd|rem|set|setlocal|shift|start|title)\b)([a-zA-Z][\w.-]*)/,
        ['', 'support.function'],
      ],
      ...batLanguage.tokenizer.root,
    ],
  },
})
languages.setLanguageConfiguration('powershell', powershellConfiguration)
languages.setMonarchTokensProvider('powershell', {
  ...powershellLanguage,
  tokenizer: {
    ...powershellLanguage.tokenizer,
    root: [
      [/-[a-zA-Z][\w-]*/, 'attribute.name'],
      [/^(\s*)([a-zA-Z][\w]*-[a-zA-Z][\w-]*)/, ['', 'support.function']],
      [/([|;]\s*)([a-zA-Z][\w]*-[a-zA-Z][\w-]*)/, ['delimiter', 'support.function']],
      ...powershellLanguage.tokenizer.root,
    ],
  },
})

languages.register({ id: 'log', extensions: ['.log'], aliases: ['Log', 'log'] })
languages.setMonarchTokensProvider('log', logLanguage)

const logThemeRules: (editor.ITokenThemeRule & { color: keyof LogTokenColors })[] = [
  { token: 'comment.log.verbose', color: 'verbose' },
  { token: 'markup.changed.log.debug', color: 'debug' },
  { token: 'markup.inserted.log.info', color: 'info' },
  { token: 'markup.deleted.log.warning', color: 'warning' },
  { token: 'string.regexp.log.error', color: 'error', fontStyle: 'bold' },
  { token: 'comment.log.date', color: 'date' },
  { token: 'constant.language.log.constant', color: 'constant' },
  { token: 'string.log.string', color: 'string' },
  { token: 'string.regexp.log.exceptiontype', color: 'exceptiontype', fontStyle: 'italic' },
  { token: 'string.key.log.exception', color: 'exception', fontStyle: 'italic' },
]

const darkLanguageRules: editor.ITokenThemeRule[] = [
  { token: 'support.function.bat', foreground: 'DCDCAA' },
  { token: 'support.function.ps1', foreground: 'DCDCAA' },
  { token: 'attribute.name.ps1', foreground: '569CD6' },
]

const lightLanguageRules: editor.ITokenThemeRule[] = [
  { token: 'support.function.bat', foreground: '795E26' },
  { token: 'support.function.ps1', foreground: '795E26' },
  { token: 'attribute.name.ps1', foreground: '0000FF' },
]

export function configureLogColors(colors?: LogColors): void {
  const rulesFor = (theme: keyof LogColors) => logThemeRules.map(({ color, ...rule }) => ({
    ...rule,
    foreground: colors?.[theme][color].slice(1),
  }))
  editor.defineTheme('symmd-dark', { base: 'vs-dark', inherit: true, rules: [...rulesFor('dark'), ...darkLanguageRules], colors: {} })
  editor.defineTheme('symmd-light', { base: 'vs', inherit: true, rules: [...rulesFor('light'), ...lightLanguageRules], colors: {} })
}

export function editorTheme(theme: 'dark' | 'light'): string {
  return theme === 'dark' ? 'symmd-dark' : 'symmd-light'
}

export function resolveLanguageID(name: string): string | undefined {
  return resolveRegisteredLanguageID(name, languages.getLanguages())
}
