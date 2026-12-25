export type ProviderPreset = {
  id: string;
  label: string;
  upstream?: string;
  envVar?: string;
  /** Appended to the proxy URL because these clients expect a base that includes the version. */
  clientPath?: string;
  /** A command to show in setup instructions. */
  example?: string;
  credentialEnv?: string;
  protocol: 'anthropic-messages' | 'openai-chat' | 'openai-responses' | 'unknown';
  local: boolean;
  status: 'tested' | 'experimental' | 'unverified' | 'unsupported';
  note: string;
};

export const PROVIDERS: ProviderPreset[] = [
  {
    id: 'openai-compatible',
    label: 'Other OpenAI-compatible',
    envVar: 'OPENAI_BASE_URL',
    clientPath: '/v1',
    protocol: 'openai-chat',
    local: false,
    status: 'tested',
    note: 'Any endpoint that speaks this protocol. Pass its address with --upstream.',
  },
  {
    id: 'anthropic-compatible',
    label: 'Other Anthropic-compatible',
    envVar: 'ANTHROPIC_BASE_URL',
    protocol: 'anthropic-messages',
    local: false,
    status: 'tested',
    note: 'Any endpoint that speaks this protocol. Pass its address with --upstream.',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    example: 'claude',
    upstream: 'https://api.anthropic.com',
    envVar: 'ANTHROPIC_BASE_URL',
    credentialEnv: 'ANTHROPIC_API_KEY',
    protocol: 'anthropic-messages',
    local: false,
    status: 'experimental',
    note: 'Works with clients that honor ANTHROPIC_BASE_URL, such as Claude Code.',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    example: 'codex',
    upstream: 'https://api.openai.com/v1',
    envVar: 'OPENAI_BASE_URL',
    clientPath: '/v1',
    credentialEnv: 'OPENAI_API_KEY',
    protocol: 'openai-responses',
    local: false,
    status: 'experimental',
    note: 'Works with an API key or a ChatGPT sign-in. PaaLog passes Codex its address directly, because Codex ignores OPENAI_BASE_URL.',
  },
  {
    id: 'hermes-proxy',
    label: 'Hermes local proxy',
    upstream: 'http://127.0.0.1:8645',
    envVar: 'OPENAI_BASE_URL',
    clientPath: '/v1',
    protocol: 'openai-chat',
    local: true,
    status: 'experimental',
    note: 'Start the Hermes proxy first. Use --upstream if it listens on another port.',
  },
  {
    id: 'hermes-subscription',
    label: 'Hermes subscription',
    protocol: 'unknown',
    local: true,
    status: 'unsupported',
    note: 'Private subscription transports are outside PaaLog. Use the documented Hermes local OpenAI-compatible proxy instead.',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    upstream: 'https://openrouter.ai/api/v1',
    envVar: 'OPENAI_BASE_URL',
    clientPath: '/v1',
    credentialEnv: 'OPENAI_API_KEY',
    protocol: 'openai-chat',
    local: false,
    status: 'unverified',
    note: 'OpenAI-compatible. Cost uses list prices, which can differ from what OpenRouter charges.',
  },
  {
    id: 'openclaw',
    label: 'OpenClaw',
    envVar: 'OPENAI_BASE_URL',
    clientPath: '/v1',
    protocol: 'openai-chat',
    local: false,
    status: 'experimental',
    note: 'Point the OpenClaw custom model endpoint at PaaLog. Gateway and WebSocket traffic is not captured.',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    upstream: 'https://api.deepseek.com/v1',
    envVar: 'DEEPSEEK_BASE_URL',
    clientPath: '/v1',
    credentialEnv: 'DEEPSEEK_API_KEY',
    protocol: 'openai-chat',
    local: false,
    status: 'unverified',
    note: 'OpenAI-compatible. Uses DEEPSEEK_BASE_URL, which your client has to read.',
  },
  {
    id: 'ollama',
    label: 'Ollama',
    upstream: 'http://127.0.0.1:11434/v1',
    envVar: 'OPENAI_BASE_URL',
    clientPath: '/v1',
    protocol: 'openai-chat',
    local: true,
    status: 'unverified',
    note: 'No key needed. Start the local server first.',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    upstream: 'http://127.0.0.1:1234/v1',
    envVar: 'OPENAI_BASE_URL',
    clientPath: '/v1',
    protocol: 'openai-chat',
    local: true,
    status: 'unverified',
    note: 'No key needed. Start the local server first.',
  },
];

export function providerPreset(id: string): ProviderPreset {
  const preset = PROVIDERS.find((item) => item.id === id.toLowerCase());
  if (!preset) throw new Error(`Unknown provider '${id}'. Run paalog providers to list them.`);
  return preset;
}

/** The base URL a client should use to reach the proxy. */
export function clientBaseUrl(preset: ProviderPreset | null, proxyUrl: string): string {
  return `${proxyUrl}${preset?.clientPath ?? ''}`;
}

export function resolveUpstream(preset: ProviderPreset | null, explicit?: string): string {
  if (preset?.status === 'unsupported')
    throw new Error(`Provider '${preset.id}' is unsupported: ${preset.note}`);
  const upstream = explicit ?? preset?.upstream;
  if (!upstream)
    throw new Error(
      `Provider '${preset?.id ?? 'custom'}' needs --upstream with the API address, such as https://api.example.com`,
    );
  return upstream;
}

export function childEnvironment(
  environment: NodeJS.ProcessEnv,
  proxyUrl: string,
  endpointEnvVar?: string,
  clientUrl = proxyUrl,
): NodeJS.ProcessEnv {
  return {
    ...environment,
    PAALOG_PROXY_URL: proxyUrl,
    ...(endpointEnvVar ? { [endpointEnvVar]: clientUrl } : {}),
  };
}

/** Reads only real options, since a prompt can mention these settings too. */
function choosesProvider(argv: string[]): boolean {
  const end = argv.indexOf('--');
  const options = end < 0 ? argv : argv.slice(0, end);
  return options.some((item, position) => {
    if (item === '--oss') return true;
    const setting = /^(?:-c|--config)$/.test(options[position - 1] ?? '')
      ? item
      : /^(?:-c=?|--config=)(.+)$/s.exec(item)?.[1];
    return /^\s*(?:model_provider|openai_base_url)\s*=/.test(setting ?? '');
  });
}

/**
 * Codex ignores OPENAI_BASE_URL and tries WebSocket first, so its traffic would skip PaaLog. A
 * provider defined for this one run fixes both and leaves its configuration files alone.
 */
export function clientCommand(
  argv: string[],
  clientUrl: string,
  options: { variable?: string; local?: boolean; hasKey: boolean; settingsWin?: boolean },
): string[] {
  const name = argv[0]
    .split(/[\\/]/)
    .at(-1)!
    .replace(/\.(exe|cmd)$/i, '');
  // Claude prefers the address in its settings file over its environment. This flag beats both.
  if (name === 'claude' && options.variable === 'ANTHROPIC_BASE_URL' && options.settingsWin)
    return argv.some((item) => /^--settings(=|$)/.test(item))
      ? argv
      : [
          argv[0],
          '--settings',
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: clientUrl } }),
          ...argv.slice(1),
        ];
  if (name !== 'codex' || options.variable !== 'OPENAI_BASE_URL' || choosesProvider(argv))
    return argv;
  const credentials = options.local
    ? ''
    : options.hasKey
      ? ',env_key="OPENAI_API_KEY"'
      : ',requires_openai_auth=true';
  return [
    argv[0],
    ...['-c', 'model_provider="paalog"'],
    '-c',
    `model_providers.paalog={name="PaaLog",base_url=${JSON.stringify(clientUrl)},wire_api="responses"${credentials}}`,
    ...argv.slice(1),
  ];
}
