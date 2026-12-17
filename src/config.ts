export interface CompactionConfig {
  softLimitTokens: number;
  idleMinutes: number;
  targetTokens: number;
  headRatio: number;
  tailRatio: number;
}

export interface AsrConfig {
  enabled: boolean;
  modelPath: string;
  computeType: string;
  cpuThreads: number;
  defaultLanguage?: string;
  maxAudioSeconds: number;
  maxAudioBytes: number;
  idleUnloadMinutes: number;
  port: number;
  groupWakeWords: string[];
}

export interface AppConfig {
  secretWord: string;
  provider: string;
  providerApiKey: string;
  providerModelId: string;
  fallbackProvider?: string;
  fallbackModelId?: string;
  fallbackApiKey?: string;
  dataDir: string;
  tz: string;
  logLevel: string;
  thinkingLevel: "off" | "low" | "medium" | "high";
  systemPrompt?: string;
  minScheduleIntervalSeconds: number;
  maxSchedulesPerSession: number;
  qrHttpPort?: number;
  progressMinSteps: number;
  progressMinSeconds: number;
  messageDebounceEnabled: boolean;
  messageDebounceMs: number;
  hookPort: number;
  maxHooksPerSession: number;
  minHookCooldownSeconds: number;
  defaultHookTtlSeconds: number;
  readAllMessages: boolean;
  ackReaction?: string;
  ollamaHost?: string;
  opendesignBaseUrl?: string;
  compaction: CompactionConfig;
  asr: AsrConfig;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const secretWord = env.SECRET_WORD?.trim();
  const rawProvider = env.PROVIDER?.trim();
  const provider =
    rawProvider?.toLowerCase() === "opencodego"
      ? "opencode-go"
      : rawProvider?.toLowerCase() === "opendesign"
      ? "opendesign"
      : rawProvider?.toLowerCase() === "ollama"
      ? "ollama"
      : rawProvider?.toLowerCase() === "ollama-cloud" || rawProvider?.toLowerCase() === "ollamacloud"
      ? "ollama-cloud"
      : rawProvider;
  const providerApiKey = env.PROVIDER_API_KEY?.trim() || env.OPENDESIGN_API_KEY?.trim() || env.OLLAMA_API_KEY?.trim() || (provider === "ollama" ? "ollama" : undefined);
  const providerModelId = env.PROVIDER_MODEL_ID?.trim();

  const missing: string[] = [];
  if (!secretWord) missing.push("SECRET_WORD");
  if (!provider) missing.push("PROVIDER");
  if (!providerApiKey) missing.push("PROVIDER_API_KEY");
  if (!providerModelId) missing.push("PROVIDER_MODEL_ID");

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  const thinking = env.THINKING_LEVEL?.trim().toLowerCase();
  const validThinking: ("off" | "low" | "medium" | "high")[] = ["off", "low", "medium", "high"];
  const thinkingLevel = validThinking.includes(thinking as any)
    ? (thinking as "off" | "low" | "medium" | "high")
    : "medium";

  const minScheduleIntervalSeconds = env.MIN_SCHEDULE_INTERVAL_SECONDS
    ? parseInt(env.MIN_SCHEDULE_INTERVAL_SECONDS, 10)
    : 60;

  const maxSchedulesPerSession = env.MAX_SCHEDULES_PER_SESSION
    ? parseInt(env.MAX_SCHEDULES_PER_SESSION, 10)
    : 25;

  const qrHttpPort = env.QR_HTTP_PORT ? parseInt(env.QR_HTTP_PORT, 10) : undefined;
  const progressMinSteps = env.PROGRESS_MIN_STEPS !== undefined ? parseInt(env.PROGRESS_MIN_STEPS, 10) : 3;
  const progressMinSeconds = env.PROGRESS_MIN_SECONDS !== undefined ? parseInt(env.PROGRESS_MIN_SECONDS, 10) : 90;

  const rawDebounceEnabled = (env.MESSAGE_DEBOUNCE_ENABLED ?? env.DEBOUNCE_ENABLED)?.trim().toLowerCase();
  const parsedDebounceEnabled =
    rawDebounceEnabled === undefined || rawDebounceEnabled === ""
      ? true
      : !["false", "0", "no", "off"].includes(rawDebounceEnabled);

  const rawDebounceMs = (env.MESSAGE_DEBOUNCE_MS ?? env.DEBOUNCE_MS)?.trim();
  const parsedDebounceMs =
    rawDebounceMs !== undefined && rawDebounceMs !== "" ? parseInt(rawDebounceMs, 10) : 2000;
  const messageDebounceMs = Number.isNaN(parsedDebounceMs) ? 2000 : Math.max(0, parsedDebounceMs);
  const messageDebounceEnabled = parsedDebounceEnabled && messageDebounceMs > 0;

  const rawHookPort = env.HOOK_PORT?.trim();
  const parsedHookPort = rawHookPort !== undefined && rawHookPort !== "" ? parseInt(rawHookPort, 10) : 18790;
  const hookPort = Number.isNaN(parsedHookPort) || parsedHookPort < 0 ? 18790 : parsedHookPort;

  const rawMaxHooks = env.MAX_HOOKS_PER_SESSION?.trim();
  const parsedMaxHooks = rawMaxHooks ? parseInt(rawMaxHooks, 10) : 25;
  const maxHooksPerSession = Number.isNaN(parsedMaxHooks) || parsedMaxHooks <= 0 ? 25 : parsedMaxHooks;

  const rawMinCooldown = env.MIN_HOOK_COOLDOWN_SECONDS?.trim();
  const parsedMinCooldown =
    rawMinCooldown !== undefined && rawMinCooldown !== "" ? parseInt(rawMinCooldown, 10) : 15;
  const minHookCooldownSeconds =
    Number.isNaN(parsedMinCooldown) || parsedMinCooldown < 0 ? 15 : parsedMinCooldown;

  const rawDefaultTtl = env.DEFAULT_HOOK_TTL_SECONDS?.trim();
  const parsedDefaultTtl = rawDefaultTtl ? parseInt(rawDefaultTtl, 10) : 86400;
  const defaultHookTtlSeconds =
    Number.isNaN(parsedDefaultTtl) || parsedDefaultTtl <= 0 ? 86400 : parsedDefaultTtl;

  const rawReadAll = (env.READ_ALL_MESSAGES ?? env.MARK_ALL_READ)?.trim().toLowerCase();
  const readAllMessages =
    rawReadAll !== undefined && ["true", "1", "yes", "on"].includes(rawReadAll);
  const ackReaction = env.ACK_REACTION?.trim() || undefined;
  const rawOllamaHost = env.OLLAMA_HOST?.trim();
  const ollamaHost =
    env.OLLAMA_BASE_URL?.trim() ||
    env.OLLAMA_URL?.trim() ||
    env.PROVIDER_BASE_URL?.trim() ||
    (rawOllamaHost && rawOllamaHost !== "0.0.0.0" && !rawOllamaHost.startsWith("0.0.0.0:") && !rawOllamaHost.startsWith("http://0.0.0.0")
      ? rawOllamaHost
      : undefined) ||
    (rawOllamaHost === "0.0.0.0" || rawOllamaHost?.startsWith("0.0.0.0:") || rawOllamaHost?.startsWith("http://0.0.0.0")
      ? "http://host.docker.internal:11434"
      : undefined);
  const opendesignBaseUrl = env.OPENDESIGN_BASE_URL?.trim() || undefined;
  if (ollamaHost) {
    process.env.OLLAMA_HOST = ollamaHost;
    process.env.OLLAMA_BASE_URL = ollamaHost;
  }
  const systemPrompt = env.SYSTEM_PROMPT?.trim() || env.CUSTOM_SYSTEM_PROMPT?.trim() || undefined;

  const fallbackModelId =
    env.FALLBACK_MODEL_ID?.trim() || env.PROVIDER_FALLBACK_MODEL_ID?.trim() || undefined;
  const rawFallbackProvider =
    env.FALLBACK_PROVIDER?.trim() || env.PROVIDER_FALLBACK?.trim() || (fallbackModelId ? provider : undefined);
  const fallbackProvider =
    rawFallbackProvider?.toLowerCase() === "opencodego"
      ? "opencode-go"
      : rawFallbackProvider?.toLowerCase() === "opendesign"
      ? "opendesign"
      : rawFallbackProvider?.toLowerCase() === "ollama"
      ? "ollama"
      : rawFallbackProvider?.toLowerCase() === "ollama-cloud" || rawFallbackProvider?.toLowerCase() === "ollamacloud"
      ? "ollama-cloud"
      : rawFallbackProvider;
  const fallbackApiKey =
    env.FALLBACK_API_KEY?.trim() || env.PROVIDER_FALLBACK_API_KEY?.trim() || (fallbackModelId ? providerApiKey : undefined);

  const compaction: CompactionConfig = {
    softLimitTokens: env.COMPACTION_SOFT_LIMIT_TOKENS
      ? parseInt(env.COMPACTION_SOFT_LIMIT_TOKENS, 10)
      : 150000,
    idleMinutes: env.COMPACTION_IDLE_MINUTES
      ? parseInt(env.COMPACTION_IDLE_MINUTES, 10)
      : 15,
    targetTokens: env.COMPACTION_TARGET_TOKENS
      ? parseInt(env.COMPACTION_TARGET_TOKENS, 10)
      : 80000,
    headRatio: env.COMPACTION_HEAD_RATIO
      ? parseInt(env.COMPACTION_HEAD_RATIO, 10)
      : 1,
    tailRatio: env.COMPACTION_TAIL_RATIO
      ? parseInt(env.COMPACTION_TAIL_RATIO, 10)
      : 3,
  };

  const asrEnabledRaw = env.ASR_ENABLED?.trim().toLowerCase();
  const asrEnabled =
    asrEnabledRaw === undefined || asrEnabledRaw === ""
      ? true
      : ["true", "1", "yes", "on"].includes(asrEnabledRaw);
  const asrModelPath = env.ASR_MODEL_PATH?.trim() || "/opt/models/whisper-large-v3-turbo-ct2";
  const asrComputeType = env.ASR_COMPUTE_TYPE?.trim() || "int8";
  const parsedCpuThreads = env.ASR_CPU_THREADS ? Number.parseInt(env.ASR_CPU_THREADS, 10) : Number.NaN;
  const asrCpuThreads =
    Number.isFinite(parsedCpuThreads) && parsedCpuThreads >= 1 ? parsedCpuThreads : 6;
  const asrDefaultLanguageRaw = env.ASR_DEFAULT_LANGUAGE?.trim();
  const asrDefaultLanguage =
    asrDefaultLanguageRaw && asrDefaultLanguageRaw.toLowerCase() !== "auto"
      ? asrDefaultLanguageRaw
      : undefined;
  const parsedMaxAudioSec = env.ASR_MAX_AUDIO_SECONDS
    ? Number.parseInt(env.ASR_MAX_AUDIO_SECONDS, 10)
    : Number.NaN;
  const asrMaxAudioSeconds =
    Number.isFinite(parsedMaxAudioSec) && parsedMaxAudioSec >= 10 ? parsedMaxAudioSec : 600;
  const parsedMaxAudioMb = env.ASR_MAX_AUDIO_MB
    ? Number.parseInt(env.ASR_MAX_AUDIO_MB, 10)
    : Number.NaN;
  const asrMaxAudioBytes =
    (Number.isFinite(parsedMaxAudioMb) && parsedMaxAudioMb >= 1 ? parsedMaxAudioMb : 25) *
    1024 *
    1024;
  const parsedIdleUnload = env.ASR_IDLE_UNLOAD_MINUTES
    ? Number.parseInt(env.ASR_IDLE_UNLOAD_MINUTES, 10)
    : Number.NaN;
  const asrIdleUnloadMinutes =
    Number.isFinite(parsedIdleUnload) && parsedIdleUnload >= 0 ? parsedIdleUnload : 10;
  const parsedAsrPort = env.ASR_PORT ? Number.parseInt(env.ASR_PORT, 10) : Number.NaN;
  const asrPort = Number.isFinite(parsedAsrPort) && parsedAsrPort >= 0 ? parsedAsrPort : 18791;
  const asrGroupWakeWords = (env.ASR_GROUP_WAKE_WORDS ?? "")
    .split(",")
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w.length > 0);

  const asr: AsrConfig = {
    enabled: asrEnabled,
    modelPath: asrModelPath,
    computeType: asrComputeType,
    cpuThreads: asrCpuThreads,
    defaultLanguage: asrDefaultLanguage,
    maxAudioSeconds: asrMaxAudioSeconds,
    maxAudioBytes: asrMaxAudioBytes,
    idleUnloadMinutes: asrIdleUnloadMinutes,
    port: asrPort,
    groupWakeWords: asrGroupWakeWords,
  };

  return {
    secretWord: secretWord!,
    provider: provider!,
    providerApiKey: providerApiKey!,
    providerModelId: providerModelId!,
    fallbackProvider,
    fallbackModelId,
    fallbackApiKey,
    dataDir: env.DATA_DIR?.trim() || "/data",
    tz: env.TZ?.trim() || "Asia/Jakarta",
    logLevel: env.LOG_LEVEL?.trim() || "info",
    thinkingLevel,
    systemPrompt,
    minScheduleIntervalSeconds,
    maxSchedulesPerSession,
    qrHttpPort,
    progressMinSteps,
    progressMinSeconds,
    messageDebounceEnabled,
    messageDebounceMs,
    hookPort,
    maxHooksPerSession,
    minHookCooldownSeconds,
    defaultHookTtlSeconds,
    readAllMessages,
    ackReaction,
    ollamaHost,
    opendesignBaseUrl,
    compaction,
    asr,
  };
}
