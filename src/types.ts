export type EndpointCategory = "CREATE" | "READ" | "UPDATE" | "DELETE" | "EXECUTE";

export type DangerLevel = "safe" | "reversible" | "destructive" | "dangerous" | "forbidden";

export type InferenceSource =
  | "direct_source_metadata"
  | "deterministic_normalization"
  | "heuristic_classification"
  | "manual_override";

export interface StreamableHttpTransportConfig {
  type: "streamable_http";
}

/** Launch config for a local stdio MCP server; the generator reads these fields to spawn the upstream. */
export interface StdioTransportConfig {
  type: "stdio";
  command: string;
  args?: string[];
  cwd?: string;
  /** Deadline for the complete live interrogation, in milliseconds (default 30000). */
  timeout_ms?: number;
  /** Adapter environment variables copied into the child. */
  env_passthrough?: string[];
  /** Fixed child environment values; "${env:VAR}" references are resolved at spawn time. */
  env?: Record<string, string>;
}

export type InterrogationConfig = {
  name: string;
  auth?: {
    type: "bearer";
    token_env?: string;
    token_command?: string;
    header?: string;
    prefix?: string;
  };
  headers?: Record<string, string>;
  /** Classification inputs beyond tool names and descriptions. */
  classification?: {
    /**
     * Field on each tool holding canonical effect flags (see effects-classification.ts); a dotted
     * path such as "_meta.example/effects" reaches vendor metadata. Defaults to "effects".
     * For interoperability with clients that strip unknown tool keys, prefer flags under _meta.
     */
    effects_field?: string;
  };
  sample_operations?: Array<{
    tool: string;
    arguments?: Record<string, unknown>;
  }>;
} & (
  | { transport: StreamableHttpTransportConfig; server_url: string }
  | { transport: StdioTransportConfig; server_url?: string }
);

export interface DiscoveryWarning {
  code: string;
  severity: "info" | "warning" | "error";
  message: string;
  tool?: string;
  field?: string;
  heuristic?: string;
}

export interface DiscoveryParam {
  name: string;
  original_name: string;
  type: string;
  required: boolean;
  description?: string;
  default?: unknown;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  pattern?: string;
  format?: string;
  source_path: string;
}

export interface NormalizedOperation {
  source_tool_name: string;
  operation_name: string;
  title?: string;
  description: string;
  endpoint: EndpointCategory;
  endpoint_confidence: "high" | "medium" | "low";
  danger_level: DangerLevel;
  needs_review: boolean;
  review_reasons: string[];
  params: DiscoveryParam[];
  maps_to: string;
  returns: {
    type: "object";
    name: string;
    description: string;
  };
  provenance: {
    name: string;
    description?: string;
    annotations?: string[];
    input_schema_present: boolean;
    inference_sources?: {
      operation_name?: InferenceSource;
      description?: InferenceSource;
      endpoint?: InferenceSource;
      danger_level?: InferenceSource;
      maps_to?: InferenceSource;
    };
  };
}

/** Lengths of compact JSON in UTF-16 code units, including quotes and escapes. */
export interface CatalogFootprint {
  tool_count: number;
  total_chars: number;
  description_chars: number;
  input_schema_chars: number;
  output_schema_chars: number;
}

export interface DiscoveryBundle {
  schema_version: "1.0.0-draft";
  source: {
    name: string;
    server_url: string;
    transport: "streamable_http" | "native-applescript" | "stdio";
    captured_at: string;
    server: {
      name?: string;
      version?: string;
      title?: string;
    };
    auth: {
      type: "bearer" | "none";
      header?: string;
      prefix?: string;
      token_env?: string;
      token_command?: string;
    };
    capture_config_redacted: Record<string, unknown>;
  };
  raw_capture: {
    tools: unknown[];
    footprint?: CatalogFootprint;
    [key: string]: unknown;
  };
  normalized_bundle: {
    operations: NormalizedOperation[];
    warnings: DiscoveryWarning[];
  };
}

export interface DiffOperationResult {
  operation: string;
  endpoint_match: boolean;
  parameter_names_match: boolean;
  missing_parameters: string[];
  extra_parameters: string[];
}

export interface DifferentialReport {
  summary: {
    source_operation_count: number;
    adapter_operation_count: number;
    missing_operations: string[];
    extra_operations: string[];
    notes?: string[];
  };
  operations: DiffOperationResult[];
}

export type ConformanceCheck = {
  name: string;
  detail: string;
} & (
  | { status: "pass"; passed: true }
  | { status: "fail"; passed: false }
  | { status: "na"; passed: null }
);

export interface ConformanceReport {
  passed: boolean;
  summary: { passed: number; failed: number; na: number };
  checks: ConformanceCheck[];
}
