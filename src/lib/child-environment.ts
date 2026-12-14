export const GOAL_KEY_NAME = 'CC_STANDING_GOALS_CLAUDE_API_KEY'
export const isGoalKeyName = (name: string) => name.toUpperCase() === GOAL_KEY_NAME

const systemNames = new Set([
  'PATH','HOME','USER','LOGNAME','SHELL','TERM','COLORTERM','LANG','LANGUAGE','TZ',
  'TMP','TEMP','TMPDIR','SYSTEMROOT','WINDIR','COMSPEC','PATHEXT','USERPROFILE','APPDATA','LOCALAPPDATA','PROGRAMDATA',
  'PROGRAMFILES','PROGRAMFILES(X86)','HOMEDRIVE','HOMEPATH','SYSTEMDRIVE',
  'XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_STATE_HOME','XDG_RUNTIME_DIR',
  'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','SSL_CERT_FILE','SSL_CERT_DIR','NODE_EXTRA_CA_CERTS',
])

export function childEnvironment(source: NodeJS.ProcessEnv, extra: (name: string) => boolean = () => false): Record<string,string> {
  const env: Record<string,string> = Object.create(null)
  for (const [name,value] of Object.entries(source)) {
    const key = name.toUpperCase()
    if (typeof value === 'string' && !isGoalKeyName(key) && (systemNames.has(key) || key.startsWith('LC_') || extra(key))) {
      env[name] = value
    }
  }
  return env
}
