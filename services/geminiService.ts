
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/

import { GoogleGenAI } from "@google/genai";
import { RepoFileTree, Citation } from '../types';

const getAiClient = () => new GoogleGenAI({ apiKey: process.env.API_KEY });

const GEMINI_4_MODEL_RE = /^gemini-4(?:-|$)/i;
export const IMAGE_MODEL_RE = /image|nano-banana/i;

export const GEMINI_MODELS = {
    DEEP_TEXT: process.env.GEMINI_INFOGRAPHIC_MODEL || process.env.GEMINI_TEXT_MODEL || 'gemini-4-neon',
    OUTLINE_TEXT: process.env.GEMINI_SUNUM_MODEL || process.env.GEMINI_TEXT_MODEL || 'gemini-4-neon',
    FAST_TEXT: process.env.GEMINI_FALLBACK_MODEL || 'gemini-4-hydrogen',
    AUDIO_TEXT: process.env.GEMINI_AUDIO_MODEL || process.env.GEMINI_FALLBACK_MODEL || 'gemini-4-hydrogen',
    IMAGE: process.env.GEMINI_IMAGE_MODEL || 'gemini-nano-banana-2.1',
    PRO_IMAGE: process.env.GEMINI_PRO_IMAGE_MODEL || 'gemini-3-pro-image',
} as const;

type Gemini4ThinkingLevel = 'LOW' | 'MEDIUM' | 'HIGH';

function stripDeprecatedSamplingParams(
    model: string,
    config: Record<string, any> = {},
    defaultThinkingLevel: Gemini4ThinkingLevel = 'MEDIUM',
    minOutputTokens: number = 8192
): Record<string, any> {
    const nextConfig: Record<string, any> = { ...config };
    if (!GEMINI_4_MODEL_RE.test(model)) {
        return nextConfig;
    }

    delete nextConfig.temperature;
    delete nextConfig.topP;
    delete nextConfig.top_p;
    delete nextConfig.topK;
    delete nextConfig.top_k;

    const currentMax = typeof nextConfig.maxOutputTokens === 'number' ? nextConfig.maxOutputTokens : 0;
    nextConfig.maxOutputTokens = Math.max(currentMax, minOutputTokens, 8192);

    const existingThinking = nextConfig.thinkingConfig ? { ...nextConfig.thinkingConfig } : {};
    delete existingThinking.thinkingBudget;
    delete existingThinking.thinking_budget;
    const rawLevel = String(existingThinking.thinkingLevel || defaultThinkingLevel).toUpperCase();
    existingThinking.thinkingLevel = rawLevel === 'MINIMAL' ? 'LOW' : rawLevel;
    nextConfig.thinkingConfig = existingThinking;

    return nextConfig;
}

function shouldFallbackModel(error: any): boolean {
    const status = error?.status || error?.statusCode || error?.code;
    const msg = String(error?.message || '').toLowerCase();
    return (
        status === 403 ||
        status === 404 ||
        status === 429 ||
        msg.includes('403') ||
        msg.includes('404') ||
        msg.includes('429') ||
        msg.includes('quota') ||
        msg.includes('permission') ||
        msg.includes('billing') ||
        msg.includes('tier') ||
        msg.includes('not found') ||
        msg.includes('unavailable')
    );
}

async function generateTextWithFallback(
    ai: GoogleGenAI,
    primaryModel: string,
    fallbackModel: string,
    contents: any,
    config: Record<string, any> = {},
    defaultThinkingLevel: Gemini4ThinkingLevel = 'MEDIUM',
    minOutputTokens: number = 16384
) {
    try {
        return await ai.models.generateContent({
            model: primaryModel,
            contents,
            config: stripDeprecatedSamplingParams(primaryModel, config, defaultThinkingLevel, minOutputTokens),
        });
    } catch (error: any) {
        if (primaryModel !== fallbackModel && shouldFallbackModel(error)) {
            console.warn(`Primary model ${primaryModel} failed, falling back to ${fallbackModel}:`, error?.message || error);
            return await ai.models.generateContent({
                model: fallbackModel,
                contents,
                config: stripDeprecatedSamplingParams(fallbackModel, config, defaultThinkingLevel, minOutputTokens),
            });
        }
        throw error;
    }
}

async function generateImageWithFallback(
    ai: GoogleGenAI,
    primaryModel: string,
    fallbackModel: string,
    contents: any,
    config: Record<string, any> = {}
) {
    if (!IMAGE_MODEL_RE.test(primaryModel)) {
        throw new Error(`Invalid image generation model: ${primaryModel}`);
    }
    try {
        return await ai.models.generateContent({
            model: primaryModel,
            contents,
            config,
        });
    } catch (error: any) {
        if (primaryModel !== fallbackModel && IMAGE_MODEL_RE.test(fallbackModel) && shouldFallbackModel(error)) {
            console.warn(`Primary image model ${primaryModel} failed, falling back to ${fallbackModel}:`, error?.message || error);
            return await ai.models.generateContent({
                model: fallbackModel,
                contents,
                config,
            });
        }
        throw error;
    }
}

function selectInfographicImageModels(imageSize: "1K" | "2K" | "4K"): { primary: string; fallback: string } {
    if (imageSize === "4K") {
        return { primary: GEMINI_MODELS.PRO_IMAGE, fallback: GEMINI_MODELS.IMAGE };
    }
    return { primary: GEMINI_MODELS.IMAGE, fallback: GEMINI_MODELS.PRO_IMAGE };
}

function cleanJsonResponse(text: string): string {
    return text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
}

export interface InfographicResult {
    imageData: string | null;
    citations: Citation[];
    analysisText?: string;
}

export interface PresentationOutline {
    title: string;
    slides: { title: string; content: string; keyPoints: string[]; visualPrompt: string }[];
    citations: Citation[];
}

const handleApiError = (error: any) => {
    console.error("Gemini API Error:", error);
    if (error?.message?.includes("Requested entity was not found")) {
        window.dispatchEvent(new CustomEvent('reset-api-key'));
    }
    throw error;
};

/**
 * SUNUM TASLAĞI OLUŞTURUCU - Gemini 4 Neon (yedek: Gemini 4 Hydrogen)
 * Uses Gemini 4 Neon for structured research and presentation outlining.
 */
export async function generatePresentationOutline(
    input: string, 
    slideCount: number,
    fileBase64?: string,
    mimeType?: string,
    language: string = "Turkish"
): Promise<PresentationOutline> {
    const ai = getAiClient();
    let prompt = `ROLE: Advanced Presentation Strategist.
    INPUT TOPIC/CONTENT/URL: ${input}.
    LANGUAGE: ${language}.
    
    TASK: 
    1. Analyze the provided input (topic, text, or URL). If it's a topic or URL, research current data/trends using Google Search.
    2. Create a high-impact presentation outline with EXACTLY ${slideCount} slides.
    3. Each slide must have a title, short descriptive paragraph, 3 key bullet points, and a "visualPrompt" describing an image that would fit this slide (for an AI image generator).
    
    Format output strictly as JSON following this schema:
    {
        "title": "Presentation Main Title",
        "slides": [
            { "title": "Slide Title", "content": "Brief overview", "keyPoints": ["point 1", "point 2", "point 3"], "visualPrompt": "A futuristic image of..." }
        ]
    }
    `;

    const parts: any[] = [];
    if (fileBase64 && mimeType) {
        parts.push({ inlineData: { data: fileBase64, mimeType } });
        prompt += "\n\nAlso consider the attached file content for the presentation.";
    }
    parts.push({ text: prompt });

    try {
        const response = await generateTextWithFallback(
            ai,
            GEMINI_MODELS.OUTLINE_TEXT,
            GEMINI_MODELS.FAST_TEXT,
            { parts },
            { 
                tools: [{ googleSearch: {} }],
                responseMimeType: "application/json",
            },
            'MEDIUM',
            16384
        );

        const data = JSON.parse(cleanJsonResponse(response.text || "{}"));
        const citations: Citation[] = [];
        const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks;
        if (chunks) {
            chunks.forEach((chunk: any) => {
                if (chunk.web?.uri) {
                    citations.push({ uri: chunk.web.uri, title: chunk.web.title || "Kaynak" });
                }
            });
        }
        return { ...data, citations };
    } catch (e: any) {
        return handleApiError(e);
    }
}

/**
 * SLAYT GÖRSELİ OLUŞTURUCU - Gemini Nano Banana 2.1 (yedek: Gemini 3 Pro Image)
 * Generates a visual background or key visual for a slide.
 */
export async function generateSlideVisual(prompt: string, style: string = "Professional Modern"): Promise<string | null> {
    const ai = getAiClient();
    const fullPrompt = `Presentation Slide Visual: ${prompt}. Style: ${style}. 
    High-quality, clean, minimalist background with space for text overlays. 
    Cinematic lighting, 4K resolution.`;

    try {
        const response = await generateImageWithFallback(
            ai,
            GEMINI_MODELS.IMAGE,
            GEMINI_MODELS.PRO_IMAGE,
            { parts: [{ text: fullPrompt }] },
            { 
                imageConfig: { aspectRatio: "16:9" }
            }
        );
        
        const part = response.candidates?.[0]?.content?.parts?.find(p => p.inlineData);
        return part?.inlineData?.data || null;
    } catch (error) {
        return handleApiError(error);
    }
}

/**
 * SES DÖKÜMÜ - Gemini 4 Hydrogen
 */
export async function transcribeAudio(base64Audio: string, mimeType: string): Promise<string> {
    const ai = getAiClient();
    const response = await ai.models.generateContent({
        model: GEMINI_MODELS.AUDIO_TEXT,
        contents: {
            parts: [
                { inlineData: { data: base64Audio, mimeType } },
                { text: "Lütfen bu ses kaydını metne dök. Sadece metni döndür." }
            ]
        },
        config: stripDeprecatedSamplingParams(GEMINI_MODELS.AUDIO_TEXT, {}, 'LOW', 8192)
    });
    return response.text || "Ses çözümlenemedi.";
}

/**
 * AGENTIC YOUTUBE ANALİZİ
 */
export async function generateYoutubeInfographic(
  youtubeUrl: string,
  style: string,
  onProgress?: (stage: string) => void,
  language: string = "Turkish",
  aspectRatio: "16:9" | "9:16" = "9:16",
  imageSize: "1K" | "2K" | "4K" = "2K"
): Promise<InfographicResult> {
    const ai = getAiClient();
    if (onProgress) onProgress("ÖĞRENME AJANI BAŞLATILDI: VİDEO TRANSKRİPTİ ARANIYOR...");

    // Geliştirilmiş regex: URL'den video ID'sini çıkarır
    const videoIdMatch = youtubeUrl.match(/(?:youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?|shorts|live)\/|.*[?&]v=)|youtu\.be\/|youtube\.com\/embed\/)([a-zA-Z0-9_-]{11})/i);
    const videoId = videoIdMatch ? videoIdMatch[1] : null;

    if (!videoId) throw new Error("GEÇERSİZ_URL: YouTube video ID'si tespit edilemedi.");

    const agentPrompt = `ROLE: Advanced Learning & Transcription Agent.
    TARGET: YouTube Video ID ${videoId}.
    
    TASK 1 (RETRIEVAL): Use Google Search Grounding to find the EXACT transcript or a verbatim summary of this video's audio content.
    TASK 2 (PROCESSING): Perform a structural analysis in ${language}. Extract core arguments and key data.
    TASK 3 (VERIFICATION): If evidence is missing, fail with: "SOURCE_UNREACHABLE".
    
    Present output as a high-density educational report for an infographic.`;

    try {
        const response = await generateTextWithFallback(
            ai,
            GEMINI_MODELS.DEEP_TEXT,
            GEMINI_MODELS.FAST_TEXT,
            agentPrompt,
            { 
                tools: [{ googleSearch: {} }],
            },
            'MEDIUM',
            16384
        );
        
        const summary = response.text || "";
        if (summary.includes("SOURCE_UNREACHABLE")) {
            throw new Error("VİDEO İÇERİĞİ ÇÖZÜMLENEMEDİ: Ajan bu videonun transkriptini web üzerinde bulamadı.");
        }

        const citations: Citation[] = [];
        const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks;
        if (chunks) {
            chunks.forEach((chunk: any) => {
                if (chunk.web?.uri) {
                    citations.push({ uri: chunk.web.uri, title: chunk.web.title || "Kaynak" });
                }
            });
        }

        const imgResult = await finalizeInfographic(summary, style, onProgress, language, aspectRatio, imageSize);
        return { ...imgResult, analysisText: summary, citations };
    } catch (e: any) {
        if (e.message.includes("ÇÖZÜMLENEMEDİ")) throw e;
        return handleApiError(e);
    }
}

/**
 * GÖRSEL TASARIM MOTORU
 */
async function finalizeInfographic(
    summary: string,
    style: string,
    onProgress?: (stage: string) => void,
    language: string = "Turkish",
    aspectRatio: "16:9" | "9:16" = "16:9",
    imageSize: "1K" | "2K" | "4K" = "1K"
): Promise<InfographicResult> {
    const ai = getAiClient();
    if (onProgress) onProgress(`${imageSize} İNFOGRAFİK TASARLANIYOR...`);

    const imagePrompt = `PROFESSIONAL LEARNING INFOGRAPHIC: 
    DATA SOURCE: ${summary}
    STYLING: ${style}. LANGUAGE: ${language}. 
    QUALITY: ${imageSize} Ultra HD.
    LAYOUT: ${aspectRatio}.
    REQUIREMENTS: Clear typography, educational structure, transcription-based accuracy. High contrast visuals.`;

    const { primary, fallback } = selectInfographicImageModels(imageSize);

    try {
        const response = await generateImageWithFallback(
            ai,
            primary,
            fallback,
            { parts: [{ text: imagePrompt }] },
            { 
                imageConfig: { aspectRatio, imageSize }
            }
        );
        const parts = response.candidates?.[0]?.content?.parts || [];
        const imageData = parts.find(p => p.inlineData)?.inlineData?.data || null;
        return { imageData, citations: [] };
    } catch (error) {
        return handleApiError(error);
    }
}

export async function generateArticleInfographic(
  url: string, 
  style: string, 
  onProgress?: (stage: string) => void,
  language: string = "Turkish",
  aspectRatio: "16:9" | "9:16" = "16:9",
  imageSize: "1K" | "2K" | "4K" = "1K"
): Promise<InfographicResult> {
    const ai = getAiClient();
    if (onProgress) onProgress("AJAN MAKALE ANALİZİ YAPIYOR...");
    const analysisResponse = await generateTextWithFallback(
        ai,
        GEMINI_MODELS.DEEP_TEXT,
        GEMINI_MODELS.FAST_TEXT,
        `Exhaustive research and brief for URL: ${url}. Lang: ${language}.`,
        { 
            tools: [{ googleSearch: {} }],
        },
        'MEDIUM',
        16384
    );
    return await finalizeInfographic(analysisResponse.text || "", style, onProgress, language, aspectRatio, imageSize);
}

export async function generateInfographicFromText(
  text: string,
  style: string,
  onProgress?: (stage: string) => void,
  language: string = "Turkish",
  aspectRatio: "16:9" | "9:16" = "16:9",
  imageSize: "1K" | "2K" | "4K" = "1K"
): Promise<InfographicResult> {
    return await finalizeInfographic(text, style, onProgress, language, aspectRatio, imageSize);
}

export async function generateInfographicFromFile(
  fileBase64: string,
  mimeType: string,
  style: string,
  onProgress?: (stage: string) => void,
  language: string = "Turkish",
  aspectRatio: "16:9" | "9:16" = "16:9",
  imageSize: "1K" | "2K" | "4K" = "1K"
): Promise<InfographicResult> {
    const ai = getAiClient();
    if (onProgress) onProgress("DOSYA ANALİZ EDİLİYOR...");
    const response = await generateTextWithFallback(
        ai,
        GEMINI_MODELS.DEEP_TEXT,
        GEMINI_MODELS.FAST_TEXT,
        {
            parts: [
                { inlineData: { data: fileBase64, mimeType } }, 
                { text: `Detailed infographic brief from this file in ${language}.` }
            ]
        },
        {},
        'MEDIUM',
        16384
    );
    return await finalizeInfographic(response.text || "", style, onProgress, language, aspectRatio, imageSize);
}

export async function generateInfographic(
  repoName: string, 
  fileTree: RepoFileTree[], 
  style: string, 
  is3D: boolean = false,
  language: string = "Turkish",
  aspectRatio: "16:9" | "9:16" = "16:9",
  imageSize: "1K" | "2K" | "4K" = "1K"
): Promise<string | null> {
  const ai = getAiClient();
  const limitedTree = fileTree.slice(0, 100).map(f => f.path).join(', ');
  
  let prompt = `DEEP DARK MODE Technical Architecture Diagram for ${repoName}. Style: ${style}. Lang: ${language}. High contrast, neon accents, dark background. Files: ${limitedTree}`;
  
  if (is3D) {
      prompt = `PROFESSIONAL DEEP DARK 3D Holographic Model of ${repoName} code structure. 
      Style: ${style}. 4K Ultra HD resolution. 
      Vibrant neon connections on a pitch-black background. 
      Hyper-realistic 3D technical mapping with glow effects. 
      Language: ${language}. Clear legible code labels.`;
  }

  const { primary, fallback } = selectInfographicImageModels(imageSize);
  const response = await generateImageWithFallback(
    ai,
    primary,
    fallback,
    { parts: [{ text: prompt }] },
    { imageConfig: { aspectRatio, imageSize } }
  );
  return response.candidates?.[0]?.content?.parts?.find(p => p.inlineData)?.inlineData?.data || null;
}

export async function generatePurposeInfographic(
  repoName: string, 
  fileTree: RepoFileTree[], 
  style: string, 
  language: string = "Turkish",
  aspectRatio: "16:9" | "9:16" = "16:9",
  imageSize: "1K" | "2K" | "4K" = "1K"
): Promise<string | null> {
  const ai = getAiClient();
  const limitedTree = fileTree.slice(0, 50).map(f => f.path).join(', ');
  
  const prompt = `A highly professional, educational infographic explaining the core purpose, main features, and use cases of the software project named "${repoName}". 
  Style: ${style}. Language: ${language}. 
  Make it visually engaging, easy to understand for both technical and non-technical audiences. 
  Include icons, flowcharts, or diagrams that represent what the project does based on these files: ${limitedTree}.
  High contrast, modern design, 4K Ultra HD resolution.`;

  const { primary, fallback } = selectInfographicImageModels(imageSize);

  try {
      const response = await generateImageWithFallback(
        ai,
        primary,
        fallback,
        { parts: [{ text: prompt }] },
        { imageConfig: { aspectRatio, imageSize } }
      );
      const part = response.candidates?.[0]?.content?.parts?.find(p => p.inlineData);
      return part?.inlineData?.data || null;
  } catch (error) {
      console.error("Purpose Infographic Error:", error);
      return null;
  }
}

export async function analyzeRepoFeatures(repoName: string, fileTree: RepoFileTree[], language: string = "Turkish"): Promise<string> {
    const ai = getAiClient();
    const prompt = `Extract top 5 features of ${repoName}. Lang: ${language}. Files: ${fileTree.slice(0, 50).map(f => f.path).join(', ')}`;
    const response = await generateTextWithFallback(
        ai,
        GEMINI_MODELS.DEEP_TEXT,
        GEMINI_MODELS.FAST_TEXT,
        prompt,
        {},
        'MEDIUM',
        16384
    );
    return response.text || "Başarısız.";
}

export async function editImageWithGemini(base64Data: string, mimeType: string, prompt: string): Promise<string | null> {
  const ai = getAiClient();
  const response = await generateImageWithFallback(
    ai,
    GEMINI_MODELS.IMAGE,
    GEMINI_MODELS.PRO_IMAGE,
    {
      parts: [
        { inlineData: { data: base64Data, mimeType } },
        { text: prompt }
      ]
    },
    { imageConfig: { imageSize: "2K" } }
  );
  return response.candidates?.[0]?.content?.parts?.find(p => p.inlineData)?.inlineData?.data || null;
}

export async function askNodeSpecificQuestion(nodeLabel: string, question: string, fileTree: RepoFileTree[]): Promise<string> {
  const ai = getAiClient();
  const response = await generateTextWithFallback(
       ai,
       GEMINI_MODELS.DEEP_TEXT,
       GEMINI_MODELS.FAST_TEXT,
       `Node: ${nodeLabel}. Query: ${question}. Context: ${fileTree.length} files.`,
       {},
       'LOW',
       8192
  );
  return response.text || "Yanıt yok.";
}
