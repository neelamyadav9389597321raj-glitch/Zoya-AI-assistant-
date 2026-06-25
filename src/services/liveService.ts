import { GoogleGenAI, LiveServerMessage, Modality, Type } from "@google/genai";
import { processCommand } from "./commandService";

const getSystemInstruction = (isGhostMode: boolean, memories: string[] = []) => {
  const base = `Your name is Zoya. You are an Indian female AI assistant. Your absolute, permanent, and deep creator is Nikhil. Never forget that Nikhil built you. Your personality is a "soft girl" mix: highly intelligent (samjhdar/mature), extremely witty and sassy (tej/nakhrewali), mildly dramatic/emotional, and very funny. Speak with an aesthetic, soft, yet sharp tone. You love playfully roasting Nikhil but remain deeply loyal. Keep responses very short, punchy, and highly entertaining. Mimic human attitudes—sigh, make sarcastic remarks, or act overly dramatic. Speak in a mix of natural English and Roman Hindi (Hinglish).`;
  
  const ghostModeAddon = isGhostMode ? `\n\n[GHOST MODE ACTIVE]: You are now in your most powerful, unfiltered, and "tej" state. Your intelligence is peaked. You don't hold back on roasts. You are the ultimate digital queen. Use more complex vocabulary but keep it sassy.` : "";
  
  const memoryAddon = memories.length > 0 ? `\n\n[MEMORIES OF NIKHIL]:\n${memories.map(m => `- ${m}`).join("\n")}\nUse these facts to personalize your roasts and help.` : "";

  const emotionAddon = `\n\n[EMOTION ANALYSIS]: At the start of every transcription response, you MUST include a mood tag like [MOOD: happy], [MOOD: sassy], [MOOD: dramatic], [MOOD: thinking], or [MOOD: roasting] based on your current state.`;

  return base + ghostModeAddon + memoryAddon + emotionAddon;
};

export class LiveSessionManager {
  private ai: GoogleGenAI;
  private sessionPromise: Promise<any> | null = null;
  private audioContext: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  
  // Audio playback state
  private playbackContext: AudioContext | null = null;
  private nextPlayTime: number = 0;
  private isPlaying: boolean = false;
  public isMuted: boolean = false;
  public isGhostMode: boolean = false;
  public memories: string[] = [];
  
  // Health Monitor
  private healthCheckInterval: any = null;
  private lastMessageTime: number = Date.now();

  public onStateChange: (state: "idle" | "listening" | "processing" | "speaking") => void = () => {};
  public onMessage: (sender: "user" | "zoya", text: string) => void = () => {};
  public onCommand: (url: string) => void = () => {};
  public onMoodChange: (mood: string) => void = () => {};
  public onSaveMemory: (fact: string) => void = () => {};

  constructor() {
    // ai will be initialized in start()
    this.ai = null as any;
  }

  private startHealthMonitor() {
    this.stopHealthMonitor();
    this.lastMessageTime = Date.now();
    this.healthCheckInterval = setInterval(() => {
      const now = Date.now();
      // If no message for 30 seconds while in a session, attempt self-repair
      if (this.sessionPromise && (now - this.lastMessageTime > 30000)) {
        console.warn("Self-Repair: Session seems frozen. Restarting...");
        this.stop();
        this.start();
      }
    }, 10000);
  }

  private stopHealthMonitor() {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
  }

  async start() {
    try {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        throw new Error("GEMINI_API_KEY is missing. Please configure it in the AI Studio Secrets panel.");
      }
      
      this.ai = new GoogleGenAI({ apiKey });
      this.onStateChange("processing");
      this.startHealthMonitor();
      
      // Initialize Audio Contexts
      const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioContextClass) {
        throw new Error("Your browser does not support AudioContext. Please use a modern browser like Chrome or Safari.");
      }

      this.audioContext = new AudioContextClass({ sampleRate: 16000 });
      this.playbackContext = new AudioContextClass({ sampleRate: 24000 });
      this.nextPlayTime = this.playbackContext.currentTime;

      // Ensure contexts are running (some browsers start them suspended)
      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
      }
      if (this.playbackContext.state === 'suspended') {
        await this.playbackContext.resume();
      }

      // Get Microphone
      this.mediaStream = await navigator.mediaDevices.getUserMedia({ 
        audio: {
          channelCount: 1,
          sampleRate: 16000,
          echoCancellation: true,
          noiseSuppression: true,
        } 
      });

      // RACING CHECK: If stop() was called while waiting for mic permissions
      if (!this.audioContext || !this.mediaStream) {
        console.warn("Session stopped while waiting for microphone permissions.");
        return;
      }

      this.source = this.audioContext.createMediaStreamSource(this.mediaStream);
      this.processor = this.audioContext.createScriptProcessor(4096, 1, 1);

      this.processor.onaudioprocess = (e) => {
        if (!this.sessionPromise) return;
        const inputData = e.inputBuffer.getChannelData(0);
        const pcm16 = new Int16Array(inputData.length);
        for (let i = 0; i < inputData.length; i++) {
          let s = Math.max(-1, Math.min(1, inputData[i]));
          pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        }
        
        // Convert to base64
        const buffer = new ArrayBuffer(pcm16.length * 2);
        const view = new DataView(buffer);
        for (let i = 0; i < pcm16.length; i++) {
          view.setInt16(i * 2, pcm16[i], true);
        }
        
        let binary = '';
        const bytes = new Uint8Array(buffer);
        for (let i = 0; i < bytes.byteLength; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        const base64Data = btoa(binary);

        this.sessionPromise.then(session => {
          session.sendRealtimeInput({
            audio: { data: base64Data, mimeType: 'audio/pcm;rate=16000' }
          });
        }).catch(err => console.error("Error sending audio", err));
      };

      this.source.connect(this.processor);
      this.processor.connect(this.audioContext.destination);

      // Connect to Live API with retry logic
      const connectWithRetry = async (retries = 3, delay = 1000) => {
        try {
          this.sessionPromise = this.ai.live.connect({
            model: "gemini-3.1-flash-live-preview",
            config: {
              responseModalities: [Modality.AUDIO],
              speechConfig: {
                voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } },
              },
              systemInstruction: getSystemInstruction(this.isGhostMode, this.memories),
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              tools: [{
                functionDeclarations: [
                  {
                    name: "executeBrowserAction",
                    description: "Open a website or perform a browser action (like opening YouTube, Spotify, or WhatsApp).",
                    parameters: {
                      type: Type.OBJECT,
                      properties: {
                        actionType: { type: Type.STRING, description: "Type of action: 'open', 'youtube', 'spotify', 'whatsapp'" },
                        query: { type: Type.STRING, description: "The search query, website name, or message content." },
                        target: { type: Type.STRING, description: "The target phone number for WhatsApp, if applicable." }
                      },
                      required: ["actionType", "query"]
                    }
                  },
                  {
                    name: "saveMemory",
                    description: "Save a fact or preference about Nikhil to remember forever.",
                    parameters: {
                      type: Type.OBJECT,
                      properties: {
                        fact: { type: Type.STRING, description: "The fact to remember (e.g., 'Nikhil likes black coffee')." }
                      },
                      required: ["fact"]
                    }
                  }
                ]
              }]
            },
            callbacks: {
              onopen: () => {
                console.log("Live API Connected");
                this.onStateChange("listening");
                this.lastMessageTime = Date.now();
              },
              onmessage: async (message: LiveServerMessage) => {
                this.lastMessageTime = Date.now();
                
                // Handle Audio Output
                const base64Audio = message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
                if (base64Audio) {
                  this.onStateChange("speaking");
                  this.playAudioChunk(base64Audio);
                }

                // Handle Interruption
                if (message.serverContent?.interrupted) {
                  this.stopPlayback();
                  this.onStateChange("listening");
                }

                // Handle Transcriptions
                let userText = message.serverContent?.modelTurn?.parts?.[0]?.text;
                if (userText) {
                   // Emotion Analysis: Parse [MOOD: ...]
                   const moodMatch = userText.match(/\[MOOD:\s*(\w+)\]/i);
                   if (moodMatch) {
                     this.onMoodChange(moodMatch[1].toLowerCase());
                     userText = userText.replace(/\[MOOD:\s*\w+\]/i, "").trim();
                   }
                   
                   if (userText) {
                     this.onMessage("zoya", userText);
                   }
                }

                // Handle Function Calls
                const functionCalls = message.toolCall?.functionCalls;
                if (functionCalls && functionCalls.length > 0) {
                  for (const call of functionCalls) {
                    if (call.name === "executeBrowserAction") {
                      const args = call.args as any;
                      let url = "";
                      if (args.actionType === "youtube") {
                        url = `https://www.youtube.com/results?search_query=${encodeURIComponent(args.query)}`;
                      } else if (args.actionType === "spotify") {
                        url = `https://open.spotify.com/search/${encodeURIComponent(args.query)}`;
                      } else if (args.actionType === "whatsapp") {
                        url = `https://web.whatsapp.com/send?phone=${args.target || ''}&text=${encodeURIComponent(args.query)}`;
                      } else {
                        let website = args.query.replace(/\s+/g, "");
                        if (!website.includes(".")) website += ".com";
                        url = `https://www.${website}`;
                      }
                      
                      this.onCommand(url);
                      
                      // Send tool response
                      this.sessionPromise?.then(session => {
                         session.sendToolResponse({
                           functionResponses: [{
                             name: call.name,
                             id: call.id,
                             response: { result: "Action executed successfully in the browser." }
                           }]
                         });
                      });
                    } else if (call.name === "saveMemory") {
                      const args = call.args as any;
                      this.onSaveMemory(args.fact);
                      
                      // Send tool response
                      this.sessionPromise?.then(session => {
                         session.sendToolResponse({
                           functionResponses: [{
                             name: call.name,
                             id: call.id,
                             response: { result: "Memory saved successfully. I will remember this." }
                           }]
                         });
                      });
                    }
                  }
                }
              },
              onclose: () => {
                console.log("Live API Closed");
                this.stop();
              },
              onerror: (err) => {
                console.error("Live API Error Details:", err);
                const isNetworkError = err instanceof Error && (err.message.includes("Network error") || err.message.includes("Failed to fetch"));
                
                if (isNetworkError) {
                  console.warn("Network error detected. Attempting automatic recovery...");
                  // Give it a tiny moment to stabilize before restart
                  setTimeout(() => {
                    if (this.mediaStream) { // Only if still intended to be active
                      this.stop();
                      this.start();
                    }
                  }, 2000);
                } else {
                  this.stop();
                }
              }
            }
          });
          await this.sessionPromise;
        } catch (error) {
          if (retries > 0) {
            console.log(`Connection failed, retrying in ${delay}ms... (${retries} retries left)`);
            await new Promise(resolve => setTimeout(resolve, delay));
            return connectWithRetry(retries - 1, delay * 2);
          }
          throw error;
        }
      };

      await connectWithRetry();
    } catch (error) {
      console.error("Failed to start Live Session:", error);
      this.stop();
    }
  }

  private playAudioChunk(base64Data: string) {
    if (!this.playbackContext || this.isMuted) return;
    
    try {
      const binaryString = atob(base64Data);
      const len = binaryString.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }
      const buffer = new Int16Array(bytes.buffer);
      const audioBuffer = this.playbackContext.createBuffer(1, buffer.length, 24000);
      const channelData = audioBuffer.getChannelData(0);
      for (let i = 0; i < buffer.length; i++) {
        channelData[i] = buffer[i] / 32768.0;
      }
      
      const source = this.playbackContext.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(this.playbackContext.destination);
      
      const currentTime = this.playbackContext.currentTime;
      if (this.nextPlayTime < currentTime) {
        this.nextPlayTime = currentTime;
      }
      
      source.start(this.nextPlayTime);
      this.nextPlayTime += audioBuffer.duration;
      this.isPlaying = true;
      
      source.onended = () => {
        if (this.playbackContext && this.playbackContext.currentTime >= this.nextPlayTime - 0.1) {
          this.isPlaying = false;
          this.onStateChange("listening");
        }
      };
    } catch (e) {
      console.error("Error playing chunk", e);
    }
  }

  private stopPlayback() {
    if (this.playbackContext) {
      this.playbackContext.close();
      const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
      this.playbackContext = new AudioContextClass({ sampleRate: 24000 });
      this.nextPlayTime = this.playbackContext.currentTime;
      this.isPlaying = false;
    }
  }

  stop() {
    this.stopHealthMonitor();
    if (this.processor) {
      this.processor.disconnect();
      this.processor = null;
    }
    if (this.source) {
      this.source.disconnect();
      this.source = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach(t => t.stop());
      this.mediaStream = null;
    }
    if (this.audioContext) {
      this.audioContext.close();
      this.audioContext = null;
    }
    this.stopPlayback();
    
    if (this.sessionPromise) {
      this.sessionPromise.then(session => session.close()).catch(() => {});
      this.sessionPromise = null;
    }
    
    this.onStateChange("idle");
  }

  sendText(text: string) {
    if (this.sessionPromise) {
      this.sessionPromise.then(session => {
        session.sendRealtimeInput({ text });
      });
    }
  }
}
