import {
  aiEnvSchema,
  baseEnvSchema,
  databaseEnvSchema,
  googleEnvSchema,
  loadConfig,
  temporalEnvSchema,
  z,
} from '@aiw/config';

export const TASK_QUEUE_WORKFLOWS = 'wf';

/** `KEY=` in an env file means "not set", not an empty value to validate. */
const emptyIsUnset = (v: unknown) =>
  typeof v === 'string' && v.trim() === '' ? undefined : typeof v === 'string' ? v.trim() : v;

export const workerEnvSchema = baseEnvSchema
  .extend(temporalEnvSchema.shape)
  .extend(databaseEnvSchema.shape)
  .extend(aiEnvSchema.shape)
  .extend(googleEnvSchema.shape)
  .extend({
    TEMPORAL_TASK_QUEUE: z.string().default(TASK_QUEUE_WORKFLOWS),
    /**
     * The JSON key of the service account that reads the Chat and Gmail event queue
     * (Pub/Sub Subscriber on CHAT_EVENTS_SUBSCRIPTION only). Without it, Chat and Gmail
     * intake is off.
     */
    GOOGLE_EVENTS_KEY_FILE: z.preprocess(emptyIsUnset, z.string().optional()),
    /** How often to look for messages that were never processed or should be retried. */
    MESSAGE_SWEEP_SECONDS: z.coerce.number().int().min(10).max(3600).default(120),
    /** A conversation quiet this long gets its facts extracted. */
    FACT_QUIET_MINUTES: z.coerce.number().int().min(1).max(1440).default(10),
    /**
     * Google Analytics 4: product events are forwarded with the Measurement Protocol when
     * both are set (GA → Admin → Data streams → Measurement Protocol API secrets).
     */
    GA_MEASUREMENT_ID: z.preprocess(
      emptyIsUnset,
      z
        .string()
        .regex(/^G-[A-Z0-9]{4,20}$/, 'Use the measurement id, e.g. G-ABC123XYZ')
        .optional(),
    ),
    GA_API_SECRET: z.preprocess(emptyIsUnset, z.string().min(10).optional()),
    /** How often stored product events are sent to Google Analytics. */
    ANALYTICS_FORWARD_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  });

export type WorkerConfig = z.infer<typeof workerEnvSchema>;

export function loadWorkerConfig(env?: Record<string, string | undefined>): WorkerConfig {
  return loadConfig(workerEnvSchema, env);
}
