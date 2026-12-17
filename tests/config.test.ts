import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("throws when required env vars are missing", () => {
    delete process.env.SECRET_WORD;
    delete process.env.PROVIDER;
    delete process.env.PROVIDER_API_KEY;
    delete process.env.PROVIDER_MODEL_ID;

    expect(() => loadConfig()).toThrow(/SECRET_WORD/);
  });

  it("loads config with valid values and sensible defaults", () => {
    process.env.SECRET_WORD = "my-secret-123";
    process.env.PROVIDER = "opencode-go";
    process.env.PROVIDER_API_KEY = "oc_test_key";
    process.env.PROVIDER_MODEL_ID = "claude-3-7-sonnet";

    const config = loadConfig();

    expect(config.secretWord).toBe("my-secret-123");
    expect(config.provider).toBe("opencode-go");
    expect(config.providerApiKey).toBe("oc_test_key");
    expect(config.providerModelId).toBe("claude-3-7-sonnet");
    expect(config.dataDir).toBe("/data");
    expect(config.tz).toBe("Asia/Jakarta");
    expect(config.logLevel).toBe("info");
    expect(config.thinkingLevel).toBe("medium");
    expect(config.minScheduleIntervalSeconds).toBe(60);
    expect(config.maxSchedulesPerSession).toBe(25);
    expect(config.qrHttpPort).toBeUndefined();
  });

  it("respects custom optional env vars", () => {
    process.env.SECRET_WORD = "custom-secret";
    process.env.PROVIDER = "custom-provider";
    process.env.PROVIDER_API_KEY = "custom_key";
    process.env.PROVIDER_MODEL_ID = "custom-model";
    process.env.DATA_DIR = "./local-data";
    process.env.TZ = "America/New_York";
    process.env.LOG_LEVEL = "debug";
    process.env.THINKING_LEVEL = "high";
    process.env.MIN_SCHEDULE_INTERVAL_SECONDS = "120";
    process.env.MAX_SCHEDULES_PER_SESSION = "50";
    process.env.QR_HTTP_PORT = "8080";

    const config = loadConfig();

    expect(config.dataDir).toBe("./local-data");
    expect(config.tz).toBe("America/New_York");
    expect(config.logLevel).toBe("debug");
    expect(config.thinkingLevel).toBe("high");
    expect(config.minScheduleIntervalSeconds).toBe(120);
    expect(config.maxSchedulesPerSession).toBe(50);
    expect(config.qrHttpPort).toBe(8080);
  });

  it("loads SYSTEM_PROMPT or CUSTOM_SYSTEM_PROMPT if provided", () => {
    process.env.SECRET_WORD = "secret";
    process.env.PROVIDER = "mock";
    process.env.PROVIDER_API_KEY = "key";
    process.env.PROVIDER_MODEL_ID = "model";
    process.env.SYSTEM_PROMPT = "Only truly trust +6281234567890";

    const config = loadConfig();
    expect(config.systemPrompt).toBe("Only truly trust +6281234567890");
  });

  it("loads intelligent compaction config with defaults or custom env vars", () => {
    process.env.SECRET_WORD = "secret";
    process.env.PROVIDER = "mock";
    process.env.PROVIDER_API_KEY = "key";
    process.env.PROVIDER_MODEL_ID = "model";

    const defaultConfig = loadConfig();
    expect(defaultConfig.compaction.softLimitTokens).toBe(150000);
    expect(defaultConfig.compaction.idleMinutes).toBe(15);
    expect(defaultConfig.compaction.targetTokens).toBe(80000);
    expect(defaultConfig.compaction.headRatio).toBe(1);
    expect(defaultConfig.compaction.tailRatio).toBe(3);
    expect(defaultConfig.progressMinSteps).toBe(3);
    expect(defaultConfig.progressMinSeconds).toBe(90);

    process.env.COMPACTION_SOFT_LIMIT_TOKENS = "200000";
    process.env.COMPACTION_IDLE_MINUTES = "30";
    process.env.COMPACTION_TARGET_TOKENS = "100000";
    process.env.COMPACTION_HEAD_RATIO = "2";
    process.env.COMPACTION_TAIL_RATIO = "5";
    process.env.PROGRESS_MIN_STEPS = "5";
    process.env.PROGRESS_MIN_SECONDS = "120";

    const customConfig = loadConfig();
    expect(customConfig.compaction.softLimitTokens).toBe(200000);
    expect(customConfig.compaction.idleMinutes).toBe(30);
    expect(customConfig.compaction.targetTokens).toBe(100000);
    expect(customConfig.compaction.headRatio).toBe(2);
    expect(customConfig.compaction.tailRatio).toBe(5);
    expect(customConfig.progressMinSteps).toBe(5);
    expect(customConfig.progressMinSeconds).toBe(120);
  });

  it("prioritizes OLLAMA_BASE_URL over OLLAMA_HOST to prevent Windows system 0.0.0.0 bind override", () => {
    process.env.SECRET_WORD = "secret";
    process.env.PROVIDER = "ollama";
    process.env.PROVIDER_API_KEY = "ollama";
    process.env.PROVIDER_MODEL_ID = "lfm3-vl:2b-q8_0-128k";
    process.env.OLLAMA_HOST = "0.0.0.0";
    process.env.OLLAMA_BASE_URL = "http://my-lan-host:11434";

    const config = loadConfig();
    expect(config.ollamaHost).toBe("http://my-lan-host:11434");
    expect(process.env.OLLAMA_HOST).toBe("http://my-lan-host:11434");

    delete process.env.OLLAMA_BASE_URL;
    process.env.OLLAMA_HOST = "0.0.0.0";
    const configBind = loadConfig();
    expect(configBind.ollamaHost).toBe("http://host.docker.internal:11434");
  });

  it("loads inbound message debounce config with defaults (enabled, 2000ms) and env overrides", () => {
    process.env.SECRET_WORD = "secret";
    process.env.PROVIDER = "mock";
    process.env.PROVIDER_API_KEY = "key";
    process.env.PROVIDER_MODEL_ID = "model";
    delete process.env.MESSAGE_DEBOUNCE_ENABLED;
    delete process.env.DEBOUNCE_ENABLED;
    delete process.env.MESSAGE_DEBOUNCE_MS;
    delete process.env.DEBOUNCE_MS;

    const defaultConfig = loadConfig();
    expect(defaultConfig.messageDebounceEnabled).toBe(true);
    expect(defaultConfig.messageDebounceMs).toBe(2000);

    process.env.MESSAGE_DEBOUNCE_MS = "1500";
    const customMsConfig = loadConfig();
    expect(customMsConfig.messageDebounceEnabled).toBe(true);
    expect(customMsConfig.messageDebounceMs).toBe(1500);

    for (const falsyVal of ["false", "0", "off"]) {
      process.env.MESSAGE_DEBOUNCE_ENABLED = falsyVal;
      expect(loadConfig().messageDebounceEnabled).toBe(false);
    }

    process.env.MESSAGE_DEBOUNCE_ENABLED = "true";
    process.env.MESSAGE_DEBOUNCE_MS = "0";
    const zeroMsConfig = loadConfig();
    expect(zeroMsConfig.messageDebounceEnabled).toBe(false);
    expect(zeroMsConfig.messageDebounceMs).toBe(0);
  });

  it("loads hook system config with defaults and env overrides", () => {
    process.env.SECRET_WORD = "secret";
    process.env.PROVIDER = "mock";
    process.env.PROVIDER_API_KEY = "key";
    process.env.PROVIDER_MODEL_ID = "model";
    delete process.env.HOOK_PORT;
    delete process.env.MAX_HOOKS_PER_SESSION;
    delete process.env.MIN_HOOK_COOLDOWN_SECONDS;
    delete process.env.DEFAULT_HOOK_TTL_SECONDS;

    const defaults = loadConfig();
    expect(defaults.hookPort).toBe(18790);
    expect(defaults.maxHooksPerSession).toBe(25);
    expect(defaults.minHookCooldownSeconds).toBe(15);
    expect(defaults.defaultHookTtlSeconds).toBe(86400);

    process.env.HOOK_PORT = "19000";
    process.env.MAX_HOOKS_PER_SESSION = "10";
    process.env.MIN_HOOK_COOLDOWN_SECONDS = "5";
    process.env.DEFAULT_HOOK_TTL_SECONDS = "3600";

    const overridden = loadConfig();
    expect(overridden.hookPort).toBe(19000);
    expect(overridden.maxHooksPerSession).toBe(10);
    expect(overridden.minHookCooldownSeconds).toBe(5);
    expect(overridden.defaultHookTtlSeconds).toBe(3600);

    process.env.HOOK_PORT = "0";
    expect(loadConfig().hookPort).toBe(0);
  });

  it("loads READ_ALL_MESSAGES read receipt toggle with false default and env overrides", () => {
    process.env.SECRET_WORD = "secret";
    process.env.PROVIDER = "mock";
    process.env.PROVIDER_API_KEY = "key";
    process.env.PROVIDER_MODEL_ID = "model";
    delete process.env.READ_ALL_MESSAGES;
    delete process.env.MARK_ALL_READ;

    expect(loadConfig().readAllMessages).toBe(false);

    for (const truthy of ["true", "1", "yes", "on"]) {
      process.env.READ_ALL_MESSAGES = truthy;
      expect(loadConfig().readAllMessages).toBe(true);
    }

    for (const falsy of ["false", "0", "off"]) {
      process.env.READ_ALL_MESSAGES = falsy;
      expect(loadConfig().readAllMessages).toBe(false);
    }

    delete process.env.READ_ALL_MESSAGES;
    process.env.MARK_ALL_READ = "true";
    expect(loadConfig().readAllMessages).toBe(true);
  });

  it("loads optional ACK_REACTION with undefined default", () => {
    process.env.SECRET_WORD = "secret";
    process.env.PROVIDER = "mock";
    process.env.PROVIDER_API_KEY = "key";
    process.env.PROVIDER_MODEL_ID = "model";
    delete process.env.ACK_REACTION;

    expect(loadConfig().ackReaction).toBeUndefined();

    process.env.ACK_REACTION = "  👀  ";
    expect(loadConfig().ackReaction).toBe("👀");

    process.env.ACK_REACTION = "   ";
    expect(loadConfig().ackReaction).toBeUndefined();
  });
});
