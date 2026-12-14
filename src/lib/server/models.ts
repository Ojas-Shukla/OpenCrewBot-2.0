// The model picker contains only providers configured by the user.
import type { ModelOption } from "@/lib/shared/types";
import { isMock } from "./config";

export function defaultModel(): string {
  if (process.env.HUGGINGFACE_API_KEY) {
    const model = (process.env.HUGGINGFACE_CHIEF_MODEL || process.env.HUGGINGFACE_MODELS || "meta-llama/Llama-3.3-70B-Instruct").split(",")[0].trim();
    return `huggingface:${model}`;
  }
  if (process.env.GROQ_API_KEY) {
    const model = (process.env.GROQ_MODELS || "llama-3.3-70b-versatile").split(",")[0].trim();
    return `groq:${model}`;
  }
  return "mock";
}

export const DEFAULT_MODEL = defaultModel();

function groqOptions(): ModelOption[] {
  if (!process.env.GROQ_API_KEY) return [];
  const provider = process.env.GROQ_PROVIDER_ID || "groq";
  return (process.env.GROQ_MODELS ?? "llama-3.3-70b-versatile")
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean)
    .map((model) => ({
      id: `groq:${model}`,
      label: model,
      provider,
      context: 0,
      tools: true,
      reasoning: false,
      vision: false,
      inputPerM: null,
      outputPerM: null,
      live: true,
    }));
}

function huggingFaceOptions(): ModelOption[] {
  if (!process.env.HUGGINGFACE_API_KEY) return [];
  const provider = process.env.HUGGINGFACE_PROVIDER_ID || "huggingface";
  const defaultModel = "meta-llama/Llama-3.3-70B-Instruct";
  return (process.env.HUGGINGFACE_MODELS ?? defaultModel)
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean)
    .map((model) => ({
      id: `huggingface:${model}`,
      label: model,
      provider,
      context: 131072,
      tools: true,
      reasoning: false,
      vision: false,
      inputPerM: null,
      outputPerM: null,
      live: true,
    }));
}

export function configuredHuggingFaceModel(): string | null {
  if (!process.env.HUGGINGFACE_API_KEY) return null;
  const model = (process.env.HUGGINGFACE_CHIEF_MODEL || process.env.HUGGINGFACE_MODELS || "meta-llama/Llama-3.3-70B-Instruct")
    .split(",")
    .map((value) => value.trim())
    .find(Boolean);
  return model ? `huggingface:${model}` : null;
}

/** The catalog contains models from configured Hugging Face and Groq providers. */
export async function listModels(fresh = false): Promise<ModelOption[]> {
  void fresh;
  const mockOption: ModelOption[] = isMock() ? [{
    id: "mock",
    label: "Scripted mock model",
    provider: "local",
    context: 0,
    tools: true,
    reasoning: false,
    vision: false,
    inputPerM: null,
    outputPerM: null,
    live: false,
  }] : [];
  const options = [...mockOption, ...huggingFaceOptions(), ...groqOptions()]
    .slice()
    .sort((a, b) => Number(b.tools) - Number(a.tools) || a.id.localeCompare(b.id));
  return options;
}

export async function findModel(id: string): Promise<ModelOption | undefined> {
  return (await listModels()).find((m) => m.id === id);
}

export function resolveModelConfiguration(id: string): string | { id: `${string}/${string}`; url: string; apiKey: string } {
  if (id.startsWith("huggingface:")) {
    const apiKey = process.env.HUGGINGFACE_API_KEY;
    const modelId = id.slice("huggingface:".length);
    const providerId = process.env.HUGGINGFACE_PROVIDER_ID || "huggingface";
    const url = process.env.HUGGINGFACE_BASE_URL || "https://router.huggingface.co/v1";
    if (!apiKey || !modelId) throw new Error("Hugging Face model requires an API key and model ID.");
    return { id: `${providerId}/${modelId}`, url, apiKey };
  }
  if (id.startsWith("groq:")) {
    const url = process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1";
    const apiKey = process.env.GROQ_API_KEY;
    const modelId = id.slice("groq:".length);
    const providerId = process.env.GROQ_PROVIDER_ID || "groq";
    if (!apiKey || !modelId) throw new Error("Groq model requires an API key and model ID.");
    return { id: `${providerId}/${modelId}`, url, apiKey };
  }
  throw new Error(`Model "${id}" is not configured by Hugging Face or Groq.`);
}

export async function modelCandidatesForTask(bot: { model: string; fallbackModels?: string[] }, taskModel?: string): Promise<string[]> {
  const all = [...new Set([taskModel, bot.model, ...(bot.fallbackModels ?? [])].filter((value): value is string => Boolean(value)))];
  const options = await listModels();
  const available = new Set(options.map((model) => model.id));
  const candidates = all.filter((model) => available.has(model));
  if (candidates.length) return candidates;
  throw new Error(`No configured model is available for this task. Tried: ${all.join(", ") || "(none)"}.`);
}

export function costUsd(model: ModelOption | undefined, input: number, output: number): number | null {
  if (!model || model.inputPerM === null || model.outputPerM === null) return null;
  return (input * model.inputPerM + output * model.outputPerM) / 1e6;
}

export async function routeModelForTask(
  bot: { model: string; fallbackModels?: string[] },
  taskDescription: string,
): Promise<string> {
  const candidates = [bot.model, ...(bot.fallbackModels ?? [])].filter(Boolean);
  const available = await listModels();
  const availableIds = new Set(available.map((model) => model.id));
  const usable = candidates.find((candidate) => availableIds.has(candidate));
  if (usable) return usable;
  if (process.env.LOCAL_MODEL_ID && taskDescription.trim()) return process.env.LOCAL_MODEL_ID;
  return candidates[0] ?? DEFAULT_MODEL;
}
