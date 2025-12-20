/**
 * AI Provider Abstraction
 * 
 * Allows switching between Azure OpenAI and Google Gemini via environment variables.
 * All AI functions in this library should use getAI() to make calls.
 */

import OpenAI from 'openai';
import { GoogleGenAI } from '@google/genai';

// ============================================================================
// Types
// ============================================================================

export type ProviderType = 'azure' | 'gemini';

export interface FunctionDeclaration {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
  parametersJsonSchema?: Record<string, unknown>;
  responseJsonSchema?: Record<string, unknown>;
}

export interface GenerateContentConfig {
  systemInstruction?: string | { text: string };
  tools?: Array<{ functionDeclarations?: FunctionDeclaration[] } | { tool: unknown; callTool: unknown }>;
  automaticFunctionCalling?: { disable: boolean };
  responseSchema?: Record<string, unknown>;
}

export interface AIFunctionCall {
  name: string;
  args: Record<string, unknown>;
}

export interface AIResponse {
  text: string | null;
  functionCalls: AIFunctionCall[] | null;
}

export interface AIChat {
  sendMessage(params: {
    message: string | { text: string } | Array<{ functionResponse: { name: string; response: Record<string, unknown> } }>;
  }): Promise<AIResponse>;
}

export interface AIChats {
  create(config: { model: string; config?: GenerateContentConfig }): AIChat;
}

export interface AIProvider {
  chats: AIChats;
  generateContent(prompt: string, options?: {
    model?: string;
    responseSchema?: Record<string, unknown>;
  }): Promise<AIResponse>;
}

// ============================================================================
// Azure OpenAI Provider
// ============================================================================

class AzureChat implements AIChat {
  private client: OpenAI;
  private model: string;
  private systemInstruction?: string;
  private tools?: FunctionDeclaration[];
  private messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  private toolCallbacks?: {
    tool: () => Promise<{ functionDeclarations: FunctionDeclaration[] }>;
    callTool: (calls: AIFunctionCall[]) => Promise<Array<{ functionResponse: { name: string; response: Record<string, unknown> } }>>;
  };
  private automaticFunctionCalling: boolean = false;
  private pendingToolCalls: Map<string, string> = new Map();

  constructor(client: OpenAI, model: string, config?: GenerateContentConfig) {
    this.client = client;
    this.model = model;
    
    if (config?.systemInstruction) {
      this.systemInstruction = typeof config.systemInstruction === 'string' 
        ? config.systemInstruction 
        : config.systemInstruction.text;
      this.messages.push({ role: 'system', content: this.systemInstruction });
    }

    if (config?.tools && Array.isArray(config.tools)) {
      for (const toolConfig of config.tools) {
        if ('functionDeclarations' in toolConfig) {
          this.tools = toolConfig.functionDeclarations as FunctionDeclaration[];
        } else if ('tool' in toolConfig && 'callTool' in toolConfig) {
          this.toolCallbacks = toolConfig as any;
        }
      }
    }

    if (config?.automaticFunctionCalling?.disable === false) {
      this.automaticFunctionCalling = true;
    }
  }

  async sendMessage(params: {
    message: string | { text: string } | Array<{ functionResponse: { name: string; response: Record<string, unknown> } }>;
  }): Promise<AIResponse> {
    // Handle function responses
    if (Array.isArray(params.message)) {
      for (const item of params.message) {
        if ('functionResponse' in item) {
          const toolCallId = this.pendingToolCalls.get(item.functionResponse.name);
          this.messages.push({
            role: 'tool',
            tool_call_id: toolCallId || item.functionResponse.name,
            content: JSON.stringify(item.functionResponse.response),
          });
        }
      }
    } else {
      const text = typeof params.message === 'string' ? params.message : params.message.text;
      this.messages.push({ role: 'user', content: text });
    }

    // Build tools for API
    let tools: OpenAI.Chat.ChatCompletionTool[] | undefined;
    if (this.tools) {
      tools = this.tools.map(fn => ({
        type: 'function' as const,
        function: {
          name: fn.name,
          description: fn.description,
          parameters: (fn.parameters || fn.parametersJsonSchema) as OpenAI.FunctionParameters,
        },
      }));
    } else if (this.toolCallbacks) {
      const declarations = await this.toolCallbacks.tool();
      tools = declarations.functionDeclarations.map(fn => ({
        type: 'function' as const,
        function: {
          name: fn.name,
          description: fn.description,
          parameters: (fn.parameters || fn.parametersJsonSchema) as OpenAI.FunctionParameters,
        },
      }));
    }

    // Make API call
    const response = await this.client.chat.completions.create({
      model: this.model,
      messages: this.messages,
      tools: tools,
      tool_choice: tools ? 'auto' : undefined,
    });

    const choice = response.choices[0];
    const assistantMessage = choice.message;

    // Add assistant response to history
    this.messages.push(assistantMessage);

    // Handle tool calls
    if (assistantMessage.tool_calls && assistantMessage.tool_calls.length > 0) {
      const functionCalls: AIFunctionCall[] = assistantMessage.tool_calls
        .filter((tc): tc is OpenAI.Chat.ChatCompletionMessageToolCall & { type: 'function' } => tc.type === 'function')
        .map(tc => {
          this.pendingToolCalls.set(tc.function.name, tc.id);
          return {
            name: tc.function.name,
            args: JSON.parse(tc.function.arguments || '{}'),
          };
        });

      // Auto-execute if enabled
      if (this.automaticFunctionCalling && this.toolCallbacks) {
        const results = await this.toolCallbacks.callTool(functionCalls);
        
        for (const result of results) {
          const toolCallId = this.pendingToolCalls.get(result.functionResponse.name);
          this.messages.push({
            role: 'tool',
            tool_call_id: toolCallId || result.functionResponse.name,
            content: JSON.stringify(result.functionResponse.response),
          });
        }

        // Make another call to get the final response
        const followUp = await this.client.chat.completions.create({
          model: this.model,
          messages: this.messages,
          tools: tools,
          tool_choice: tools ? 'auto' : undefined,
        });

        const followUpChoice = followUp.choices[0];
        this.messages.push(followUpChoice.message);

        if (followUpChoice.message.tool_calls && followUpChoice.message.tool_calls.length > 0) {
          return this.handleRecursiveToolCalls(followUpChoice.message, tools);
        }

        return {
          text: followUpChoice.message.content,
          functionCalls: null,
        };
      }

      return {
        text: assistantMessage.content,
        functionCalls,
      };
    }

    return {
      text: assistantMessage.content,
      functionCalls: null,
    };
  }

  private async handleRecursiveToolCalls(
    message: OpenAI.Chat.ChatCompletionMessage,
    tools?: OpenAI.Chat.ChatCompletionTool[]
  ): Promise<AIResponse> {
    if (!message.tool_calls || !this.toolCallbacks) {
      return { text: message.content, functionCalls: null };
    }

    const functionCalls: AIFunctionCall[] = message.tool_calls
      .filter((tc): tc is OpenAI.Chat.ChatCompletionMessageToolCall & { type: 'function' } => tc.type === 'function')
      .map(tc => {
        this.pendingToolCalls.set(tc.function.name, tc.id);
        return {
          name: tc.function.name,
          args: JSON.parse(tc.function.arguments || '{}'),
        };
      });

    const results = await this.toolCallbacks.callTool(functionCalls);
    
    for (const result of results) {
      const toolCallId = this.pendingToolCalls.get(result.functionResponse.name);
      this.messages.push({
        role: 'tool',
        tool_call_id: toolCallId || result.functionResponse.name,
        content: JSON.stringify(result.functionResponse.response),
      });
    }

    const followUp = await this.client.chat.completions.create({
      model: this.model,
      messages: this.messages,
      tools: tools,
      tool_choice: tools ? 'auto' : undefined,
    });

    const followUpChoice = followUp.choices[0];
    this.messages.push(followUpChoice.message);

    if (followUpChoice.message.tool_calls && followUpChoice.message.tool_calls.length > 0) {
      return this.handleRecursiveToolCalls(followUpChoice.message, tools);
    }

    return {
      text: followUpChoice.message.content,
      functionCalls: null,
    };
  }
}

class AzureChats implements AIChats {
  private endpoint: string;
  private apiKey: string;
  private apiVersion: string;
  private defaultModel: string;

  constructor(endpoint: string, apiKey: string, apiVersion: string, defaultModel: string) {
    this.endpoint = endpoint.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.apiVersion = apiVersion;
    this.defaultModel = defaultModel;
  }

  create(config: { model: string; config?: GenerateContentConfig }): AIChat {
    const model = config.model || this.defaultModel;
    console.log(`[AzureChats.create] Model: ${model}, Endpoint: ${this.endpoint}`);
    
    const client = new OpenAI({
      apiKey: this.apiKey,
      baseURL: `${this.endpoint}/openai/deployments/${model}`,
      defaultQuery: { 'api-version': this.apiVersion },
      defaultHeaders: { 'api-key': this.apiKey },
    });

    return new AzureChat(client, model, config.config);
  }
}

class AzureProvider implements AIProvider {
  chats: AIChats;
  private endpoint: string;
  private apiKey: string;
  private apiVersion: string;
  private defaultModel: string;

  constructor(endpoint: string, apiKey: string, apiVersion: string = '2024-08-01-preview', defaultModel: string = 'gpt-4o') {
    this.endpoint = endpoint.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.apiVersion = apiVersion;
    this.defaultModel = defaultModel;
    this.chats = new AzureChats(endpoint, apiKey, apiVersion, defaultModel);
  }

  async generateContent(prompt: string, options?: {
    model?: string;
    responseSchema?: Record<string, unknown>;
  }): Promise<AIResponse> {
    const model = options?.model || this.defaultModel;
    console.log(`[AzureProvider.generateContent] Model: ${model}`);
    
    const client = new OpenAI({
      apiKey: this.apiKey,
      baseURL: `${this.endpoint}/openai/deployments/${model}`,
      defaultQuery: { 'api-version': this.apiVersion },
      defaultHeaders: { 'api-key': this.apiKey },
    });

    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
      { role: 'user', content: prompt }
    ];

    const requestParams: OpenAI.Chat.ChatCompletionCreateParams = {
      model,
      messages,
    };

    if (options?.responseSchema) {
      requestParams.response_format = {
        type: 'json_schema',
        json_schema: {
          name: 'response',
          schema: options.responseSchema,
          strict: true,
        },
      };
    }

    const response = await client.chat.completions.create(requestParams);
    
    return {
      text: response.choices[0]?.message?.content || null,
      functionCalls: null,
    };
  }
}

// ============================================================================
// Gemini Provider
// ============================================================================

class GeminiChat implements AIChat {
  private chat: any;

  constructor(chat: any) {
    this.chat = chat;
  }

  async sendMessage(params: {
    message: string | { text: string } | Array<{ functionResponse: { name: string; response: Record<string, unknown> } }>;
  }): Promise<AIResponse> {
    const response = await this.chat.sendMessage(params);
    
    const functionCalls = response.functionCalls?.map((fc: any) => ({
      name: fc.name,
      args: fc.args,
    })) || null;

    return {
      text: response.text || null,
      functionCalls: functionCalls?.length ? functionCalls : null,
    };
  }
}

class GeminiChats implements AIChats {
  private genAI: GoogleGenAI;
  private defaultModel: string;

  constructor(genAI: GoogleGenAI, defaultModel: string) {
    this.genAI = genAI;
    this.defaultModel = defaultModel;
  }

  create(config: { model: string; config?: GenerateContentConfig }): AIChat {
    const model = config.model || this.defaultModel;
    const chat = this.genAI.chats.create({
      model,
      config: {
        systemInstruction: config.config?.systemInstruction,
        tools: config.config?.tools as any,
      },
    });
    return new GeminiChat(chat);
  }
}

class GeminiProvider implements AIProvider {
  chats: AIChats;
  private genAI: GoogleGenAI;
  private defaultModel: string;

  constructor(apiKey: string, defaultModel: string = 'gemini-2.5-flash') {
    this.genAI = new GoogleGenAI({ apiKey });
    this.defaultModel = defaultModel;
    this.chats = new GeminiChats(this.genAI, defaultModel);
  }

  async generateContent(prompt: string, options?: {
    model?: string;
    responseSchema?: Record<string, unknown>;
  }): Promise<AIResponse> {
    const model = options?.model || this.defaultModel;
    
    const response = await this.genAI.models.generateContent({
      model,
      contents: prompt,
      config: {
        responseMimeType: options?.responseSchema ? 'application/json' : undefined,
        responseSchema: options?.responseSchema,
      },
    });

    return {
      text: response.text || null,
      functionCalls: null,
    };
  }
}

// ============================================================================
// Factory
// ============================================================================

let cachedProvider: AIProvider | null = null;

export function getAI(): AIProvider {
  if (cachedProvider) {
    return cachedProvider;
  }

  const providerType = (process.env.EXPO_PUBLIC_AI_PROVIDER || process.env.AI_PROVIDER || 'gemini') as ProviderType;

  if (providerType === 'azure') {
    const endpoint = process.env.EXPO_PUBLIC_AZURE_OPENAI_ENDPOINT || process.env.AZURE_OPENAI_ENDPOINT;
    const apiKey = process.env.EXPO_PUBLIC_FOUNDRY_API_KEY || process.env.AZURE_OPENAI_API_KEY;
    
    if (!endpoint || !apiKey) {
      throw new Error('Azure OpenAI requires AZURE_OPENAI_ENDPOINT and AZURE_OPENAI_API_KEY (or EXPO_PUBLIC_ variants)');
    }
    
    cachedProvider = new AzureProvider(endpoint, apiKey);
  } else {
    const apiKey = process.env.EXPO_PUBLIC_GEMINI_API_KEY || process.env.GEMINI_API_KEY;
    
    if (!apiKey) {
      throw new Error('Gemini requires GEMINI_API_KEY (or EXPO_PUBLIC_GEMINI_API_KEY)');
    }
    
    cachedProvider = new GeminiProvider(apiKey);
  }

  return cachedProvider;
}

// Reset cache (useful for testing)
export function resetProvider(): void {
  cachedProvider = null;
}

