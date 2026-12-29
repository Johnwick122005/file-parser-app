/** Hosted OCRia-nano-1 (or compatible) API provider */
import { type OcrProvider, type OcrDocumentResult } from './ocr.js';

export interface HostedOcrConfig {
  baseUrl: string;           // e.g. 'https://api.ocria.ai/v1'
  apiKey: string;            // Your API key
  timeoutMs?: number;        // Request timeout
  model?: string;            // Model name if multi-model endpoint
}

export class HostedOcr implements OcrProvider {
  readonly name = 'hosted-ocria-nano';
  private readonly config: HostedOcrConfig;

  constructor(config: HostedOcrConfig) {
    this.config = {
      timeoutMs: 120_000,
      ...config,
    };
  }

  private async request<T>(endpoint: string, body: unknown): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);
    
    try {
      const res = await fetch(`${this.config.baseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      
      clearTimeout(timeout);
      
      if (!res.ok) {
        const errorText = await res.text().catch(() => '');
        throw new Error(`Hosted OCR ${endpoint} failed (${res.status}): ${errorText}`);
      }
      
      return res.json() as Promise<T>;
    } catch (err) {
      clearTimeout(timeout);
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error(`Hosted OCR request timed out after ${this.config.timeoutMs}ms`);
      }
      throw err;
    }
  }

  async ocrImage(buffer: Buffer, extension: string): Promise<string> {
    // Convert buffer to base64
    const base64 = buffer.toString('base64');
    const mimeType = `image/${extension === 'jpg' ? 'jpeg' : extension}`;
    
    const result = await this.request<{ text: string }>('/ocr/image', {
      image: `data:${mimeType};base64,${base64}`,
      model: this.config.model,
    });
    
    return result.text;
  }

  async ocrPdf(buffer: Buffer): Promise<{ text: string; pageCount: number }> {
    const base64 = buffer.toString('base64');
    
    const result = await this.request<{ text: string; pageCount: number }>('/ocr/pdf', {
      pdf: `data:application/pdf;base64,${base64}`,
      model: this.config.model,
    });
    
    return { text: result.text, pageCount: result.pageCount };
  }

  async ocrDocument(
    buffer: Buffer,
    options: { markdown?: boolean } = {},
  ): Promise<OcrDocumentResult> {
    const base64 = buffer.toString('base64');
    
    const result = await this.request<{ 
      text: string; 
      pageCount: number; 
      markdown?: string;
      pageChars?: number[];
    }>('/ocr/document', {
      pdf: `data:application/pdf;base64,${base64}`,
      model: this.config.model,
      markdown: options.markdown ?? false,
    });
    
    return {
      text: options.markdown && result.markdown ? result.markdown : result.text,
      pageCount: result.pageCount,
      meta: {
        pageChars: result.pageChars,
        markdown: options.markdown,
        backend: this.config.model || 'hosted-ocria-nano',
      },
    };
  }
}