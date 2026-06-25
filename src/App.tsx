import React, { useState, useEffect, useRef, useCallback } from "react";
import { Mic, MicOff, Loader2, Volume2, VolumeX, Keyboard, Send, Trash2, LogIn, LogOut, Ghost, Zap, Brain } from "lucide-react";
import { getZoyaResponse, getZoyaAudio, resetZoyaSession } from "./services/geminiService";
import { processCommand } from "./services/commandService";
import { LiveSessionManager } from "./services/liveService";
import Visualizer from "./components/Visualizer";
import PermissionModal from "./components/PermissionModal";
import { playPCM } from "./utils/audioUtils";
import { motion, AnimatePresence } from "motion/react";
import { auth, db } from "./firebase";
import { signInWithPopup, GoogleAuthProvider, onAuthStateChanged, signOut } from "firebase/auth";
import { doc, getDoc, setDoc, onSnapshot, serverTimestamp, collection, addDoc, query, orderBy, limit, getDocFromServer } from "firebase/firestore";
import ErrorBoundary from "./components/ErrorBoundary";

enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  }
}

function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData.map(provider => ({
        providerId: provider.providerId,
        displayName: provider.displayName,
        email: provider.email,
        photoUrl: provider.photoURL
      })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

type AppState = "idle" | "listening" | "processing" | "speaking";

interface ChatMessage {
  id: string;
  sender: "user" | "zoya";
  text: string;
}

declare global {
  interface Window {
    SpeechRecognition: any;
    webkitSpeechRecognition: any;
  }
}

export default function App() {
  const [user, setUser] = useState<any>(null);
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [appState, setAppState] = useState<AppState>("idle");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isGhostMode, setIsGhostMode] = useState(false);
  const [mood, setMood] = useState("idle");
  const [memories, setMemories] = useState<string[]>([]);
  const [isMuted, setIsMuted] = useState(false);
  const [showTextInput, setShowTextInput] = useState(false);
  const [textInput, setTextInput] = useState("");
  const [showPermissionModal, setShowPermissionModal] = useState(false);
  const [isSessionActive, setIsSessionActive] = useState(false);
  
  const messagesRef = useRef(messages);
  const lastActivityRef = useRef(Date.now());
  const liveSessionRef = useRef<LiveSessionManager | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Self Talking Trigger
  const handleSelfTalk = useCallback(async () => {
    if (appState !== "idle" || isSessionActive || !user) return;

    setAppState("processing");
    const prompt = "You are feeling a bit bored or deep in thought. Say something sassy, aesthetic, or witty to yourself or Nikhil. Use Hinglish. Keep it under 15 words.";
    
    try {
      const responseText = await getZoyaResponse(prompt, messagesRef.current);
      const zoyaMsg: ChatMessage = { id: Date.now().toString() + "-self", sender: "zoya", text: responseText };
      const updatedMessages = [...messagesRef.current, zoyaMsg];
      setMessages(updatedMessages);
      saveMessagesToFirestore(updatedMessages);
      
      if (!isMuted) {
        setAppState("speaking");
        const audioBase64 = await getZoyaAudio(responseText);
        if (audioBase64) {
          await playPCM(audioBase64);
        }
      }
    } catch (e) {
      console.error("Self talk failed", e);
    } finally {
      setAppState("idle");
      lastActivityRef.current = Date.now();
    }
  }, [appState, isSessionActive, isMuted, user]);

  // Idle Timer for Self Talking
  useEffect(() => {
    const interval = setInterval(() => {
      const now = Date.now();
      const idleTime = now - lastActivityRef.current;
      
      // If idle for more than 3 minutes, and 30% chance to talk
      if (idleTime > 180000 && Math.random() > 0.7 && appState === "idle" && !isSessionActive) {
        handleSelfTalk();
      }
    }, 60000);

    return () => clearInterval(interval);
  }, [handleSelfTalk, appState, isSessionActive]);

  useEffect(() => {
    lastActivityRef.current = Date.now();
  }, [messages, appState, isSessionActive]);

  // Connection Test
  useEffect(() => {
    const testConnection = async () => {
      try {
        await getDocFromServer(doc(db, 'test', 'connection'));
      } catch (error) {
        if (error instanceof Error && error.message.includes('the client is offline')) {
          console.error("Please check your Firebase configuration.");
        }
      }
    };
    testConnection();
  }, []);

  // Auth Listener
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (u) => {
      setUser(u);
      setIsAuthReady(true);
      if (u) {
        // Ensure user profile exists
        const path = `users/${u.uid}`;
        try {
          await setDoc(doc(db, "users", u.uid), {
            uid: u.uid,
            name: u.displayName || "Nikhil",
            lastLogin: serverTimestamp()
          }, { merge: true });
        } catch (error) {
          handleFirestoreError(error, OperationType.WRITE, path);
        }
      }
    });
    return () => unsubscribe();
  }, []);

  // Firestore Sync for Messages
  useEffect(() => {
    if (!user) {
      setMessages([]);
      return;
    }

    const path = `users/${user.uid}/conversations/history`;
    const historyRef = doc(db, "users", user.uid, "conversations", "history");
    const unsubscribe = onSnapshot(historyRef, (docSnap) => {
      if (docSnap.exists()) {
        const data = docSnap.data();
        if (data.messages) {
          setMessages(data.messages);
        }
      }
    }, (error) => {
      handleFirestoreError(error, OperationType.GET, path);
    });

    return () => unsubscribe();
  }, [user]);

  // Firestore Sync for Memories
  useEffect(() => {
    if (!user) {
      setMemories([]);
      return;
    }

    const path = `users/${user.uid}/memories`;
    const memoriesRef = collection(db, "users", user.uid, "memories");
    const q = query(memoriesRef, orderBy("timestamp", "desc"), limit(20));
    const unsubscribe = onSnapshot(q, (snapshot) => {
      const facts = snapshot.docs.map(doc => doc.data().fact);
      setMemories(facts);
    }, (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    });

    return () => unsubscribe();
  }, [user]);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  const saveMessagesToFirestore = async (newMessages: ChatMessage[]) => {
    if (!user) return;
    const path = `users/${user.uid}/conversations/history`;
    try {
      const historyRef = doc(db, "users", user.uid, "conversations", "history");
      await setDoc(historyRef, {
        uid: user.uid,
        messages: newMessages,
        updatedAt: serverTimestamp()
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  };

  const saveMemoryToFirestore = async (fact: string) => {
    if (!user) return;
    const path = `users/${user.uid}/memories`;
    try {
      const memoriesRef = collection(db, "users", user.uid, "memories");
      await addDoc(memoriesRef, {
        fact,
        category: "learned",
        timestamp: serverTimestamp()
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, path);
    }
  };


  useEffect(() => {
    if (liveSessionRef.current) {
      liveSessionRef.current.isMuted = isMuted;
    }
  }, [isMuted]);


  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages, appState]);

  const handleTextCommand = useCallback(async (finalTranscript: string) => {
    if (!finalTranscript.trim()) {
      setAppState("idle");
      return;
    }

    const newUserMsg: ChatMessage = { id: Date.now().toString(), sender: "user", text: finalTranscript };
    const updatedMessages = [...messagesRef.current, newUserMsg];
    setMessages(updatedMessages);
    saveMessagesToFirestore(updatedMessages);
    
    // If live session is active, send text through it
    if (isSessionActive && liveSessionRef.current) {
      liveSessionRef.current.sendText(finalTranscript);
      return;
    }

    setAppState("processing");

    // 1. Check for browser commands
    const commandResult = processCommand(finalTranscript);

    let responseText = "";

    if (commandResult.isBrowserAction) {
      responseText = commandResult.action;
      const zoyaMsg: ChatMessage = { id: Date.now().toString() + "-z", sender: "zoya", text: responseText };
      const finalMessages = [...updatedMessages, zoyaMsg];
      setMessages(finalMessages);
      saveMessagesToFirestore(finalMessages);
      
      if (!isMuted) {
        setAppState("speaking");
        const audioBase64 = await getZoyaAudio(responseText);
        if (audioBase64) {
          await playPCM(audioBase64);
        }
      }

      setAppState("idle");

      setTimeout(() => {
        if (commandResult.url) {
          window.open(commandResult.url, "_blank");
        }
      }, 1500);
    } else {
      // 2. General Chit-Chat via Gemini
      responseText = await getZoyaResponse(finalTranscript, messagesRef.current);
      const zoyaMsg: ChatMessage = { id: Date.now().toString() + "-z", sender: "zoya", text: responseText };
      const finalMessages = [...updatedMessages, zoyaMsg];
      setMessages(finalMessages);
      saveMessagesToFirestore(finalMessages);
      
      if (!isMuted) {
        setAppState("speaking");
        const audioBase64 = await getZoyaAudio(responseText);
        if (audioBase64) {
          await playPCM(audioBase64);
        }
      }
      setAppState("idle");
    }
  }, [isMuted, isSessionActive, user]);

  useEffect(() => {
    return () => {
      if (liveSessionRef.current) {
        liveSessionRef.current.stop();
      }
    };
  }, []);

  const toggleListening = async () => {
    if (!user) {
      handleLogin();
      return;
    }
    if (isSessionActive) {
      setIsSessionActive(false);
      if (liveSessionRef.current) {
        liveSessionRef.current.stop();
        liveSessionRef.current = null;
      }
      setAppState("idle");
      resetZoyaSession();
    } else {
      try {
        setIsSessionActive(true);
        resetZoyaSession();
        
        const session = new LiveSessionManager();
        session.isMuted = isMuted;
        session.isGhostMode = isGhostMode;
        session.memories = memories;
        liveSessionRef.current = session;
        
        session.onStateChange = (state) => {
          setAppState(state);
        };

        session.onMoodChange = (newMood) => {
          setMood(newMood);
        };

        session.onSaveMemory = (fact) => {
          saveMemoryToFirestore(fact);
        };
        
        session.onMessage = (sender, text) => {
          const newMsg: ChatMessage = { id: Date.now().toString() + "-" + sender, sender, text };
          const updated = [...messagesRef.current, newMsg];
          setMessages(updated);
          saveMessagesToFirestore(updated);
        };
        
        session.onCommand = (url) => {
          setTimeout(() => {
            window.open(url, "_blank");
          }, 1000);
        };

        await session.start();
      } catch (e: any) {
        console.error("Failed to start session", e);
        const errorMessage = e?.message || String(e);
        if (errorMessage.includes("Permission denied") || errorMessage.includes("NotAllowedError")) {
          setShowPermissionModal(true);
        } else {
          alert(`Error starting Zoya: ${errorMessage}`);
        }
        setIsSessionActive(false);
        setAppState("idle");
        liveSessionRef.current = null;
      }
    }
  };

  const handleLogin = async () => {
    const provider = new GoogleAuthProvider();
    try {
      await signInWithPopup(auth, provider);
    } catch (e) {
      console.error("Login failed", e);
    }
  };

  const handleLogout = async () => {
    await signOut(auth);
    setMessages([]);
  };

  const clearHistory = async () => {
    if (user) {
      const path = `users/${user.uid}/conversations/history`;
      try {
        const historyRef = doc(db, "users", user.uid, "conversations", "history");
        await setDoc(historyRef, { messages: [], updatedAt: serverTimestamp() });
        setMessages([]);
      } catch (error) {
        handleFirestoreError(error, OperationType.WRITE, path);
      }
    }
  };

  const handleTextSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!textInput.trim()) return;
    
    handleTextCommand(textInput);
    setTextInput("");
    setShowTextInput(false);
  };

  const moodEmojis: Record<string, string> = {
    happy: "😊",
    sassy: "💅",
    dramatic: "🎭",
    thinking: "🤔",
    roasting: "🔥",
    idle: "✨"
  };

  return (
    <ErrorBoundary>
      <div className={`h-[100dvh] w-screen ${isGhostMode ? 'bg-black' : 'bg-[#050505]'} text-white flex flex-col items-center justify-between font-sans relative overflow-hidden m-0 p-0 transition-colors duration-700`}>
      {showPermissionModal && (
        <PermissionModal 
          onClose={() => setShowPermissionModal(false)} 
        />
      )}

      {/* Cinematic Background Gradients */}
      <div className="absolute inset-0 w-full h-full overflow-hidden pointer-events-none">
        {isGhostMode ? (
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_50%,rgba(0,255,0,0.05),transparent_70%)]" />
        ) : (
          <>
            <div className="absolute top-[-20%] left-[-10%] w-[50%] h-[50%] bg-violet-900/20 blur-[120px] rounded-full" />
            <div className="absolute bottom-[-20%] right-[-10%] w-[50%] h-[50%] bg-pink-900/20 blur-[120px] rounded-full" />
          </>
        )}
      </div>

      {/* Header */}
      <header className="absolute top-0 left-0 w-full flex justify-between items-center z-20 shrink-0 px-6 py-4 md:px-12 md:py-6">
        <div className="flex items-center gap-3">
          <div className={`w-10 h-10 rounded-full ${isGhostMode ? 'bg-green-500 shadow-green-500/50' : 'bg-gradient-to-br from-violet-600 to-pink-600 shadow-violet-500/20'} flex items-center justify-center shadow-lg transition-all duration-500`}>
            {isGhostMode ? <Ghost size={20} className="text-black" /> : <span className="text-xl font-bold italic">Z</span>}
          </div>
          <div>
            <h1 className={`text-xl md:text-2xl font-bold tracking-tighter bg-clip-text text-transparent ${isGhostMode ? 'bg-gradient-to-r from-green-400 to-green-600' : 'bg-gradient-to-r from-white to-gray-400'}`}>
              ZOYA {isGhostMode && <span className="text-xs align-top ml-1">GHOST</span>}
            </h1>
            <div className="flex items-center gap-2">
              <p className={`text-[10px] uppercase tracking-[0.2em] font-semibold ${isGhostMode ? 'text-green-500' : 'text-violet-400'}`}>
                {appState === "idle" ? "System Ready" : appState}
              </p>
              <span className="text-xs">{moodEmojis[mood] || moodEmojis.idle}</span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 md:gap-4">
          <button 
            onClick={() => setIsGhostMode(!isGhostMode)}
            className={`flex items-center gap-2 px-3 py-1.5 rounded-full border transition-all duration-500 ${isGhostMode ? 'bg-green-500/20 border-green-500/50 text-green-500 shadow-[0_0_15px_rgba(34,197,94,0.3)]' : 'bg-white/5 border-white/10 text-white/50 hover:text-white'}`}
            title="Toggle Ghost Mode"
          >
            <Zap size={14} className={isGhostMode ? "animate-pulse" : ""} />
            <span className="text-[10px] font-bold uppercase tracking-widest hidden sm:inline">Ghost Mode</span>
          </button>

          {user ? (
            <div className="flex items-center gap-3 bg-white/5 backdrop-blur-md border border-white/10 rounded-full px-4 py-1.5">
              <img 
                src={user.photoURL || `https://api.dicebear.com/7.x/avataaars/svg?seed=${user.uid}`} 
                alt="Profile" 
                className="w-6 h-6 rounded-full border border-white/20"
                referrerPolicy="no-referrer"
              />
              <span className="text-xs font-medium hidden sm:inline">{user.displayName?.split(' ')[0]}</span>
              <button 
                onClick={handleLogout}
                className="p-1 hover:text-pink-500 transition-colors"
                title="Logout"
              >
                <LogOut size={16} />
              </button>
            </div>
          ) : (
            <button 
              onClick={handleLogin}
              className="flex items-center gap-2 bg-white/10 hover:bg-white/20 backdrop-blur-md border border-white/10 rounded-full px-4 py-1.5 transition-all"
            >
              <LogIn size={16} />
              <span className="text-xs font-medium">Login</span>
            </button>
          )}
          
          <button 
            onClick={() => setIsMuted(!isMuted)}
            className={`p-2.5 rounded-full transition-all duration-300 ${isMuted ? 'bg-pink-500/20 text-pink-500 border border-pink-500/30' : 'bg-white/5 text-white/70 border border-white/10 hover:bg-white/10'}`}
          >
            {isMuted ? <VolumeX size={20} /> : <Volume2 size={20} />}
          </button>
          
          <button 
            onClick={clearHistory}
            className="p-2.5 rounded-full bg-white/5 text-white/70 border border-white/10 hover:bg-white/10 hover:text-red-400 transition-all duration-300"
            title="Clear History"
          >
            <Trash2 size={20} />
          </button>
        </div>
      </header>

      {/* Main Content - Visualizer & Chat */}
      <main className="absolute inset-0 flex flex-row items-center justify-between w-full h-full z-10 overflow-hidden pt-20 pb-24 px-4 md:px-12 pointer-events-none">
        
        {/* Left Column: Zoya Status */}
        <div className="flex w-[30%] lg:w-[25%] h-full flex-col justify-center gap-4 z-10">
          {!user && isAuthReady && (
            <motion.div 
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              className={`pointer-events-auto backdrop-blur-xl border p-6 rounded-2xl shadow-2xl ${isGhostMode ? 'bg-green-500/5 border-green-500/20' : 'bg-white/5 border-white/10'}`}
            >
              <h2 className={`text-xl font-bold mb-2 ${isGhostMode ? 'text-green-400' : ''}`}>Namaste Nikhil!</h2>
              <p className="text-xs text-gray-400 mb-4">Login to give Zoya a permanent memory.</p>
              <button 
                onClick={handleLogin}
                className={`w-full py-2 rounded-lg text-sm font-bold shadow-lg transition-transform hover:scale-105 ${isGhostMode ? 'bg-green-500 text-black shadow-green-500/20' : 'bg-gradient-to-r from-violet-600 to-pink-600 shadow-violet-500/20'}`}
              >
                Login
              </button>
            </motion.div>
          )}
          
          {memories.length > 0 && (
            <motion.div 
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              className={`p-4 rounded-xl border hidden md:block ${isGhostMode ? 'bg-green-500/5 border-green-500/20' : 'bg-white/5 border-white/10'}`}
            >
              <div className="flex items-center gap-2 mb-2">
                <Brain size={14} className={isGhostMode ? 'text-green-400' : 'text-violet-400'} />
                <span className="text-[10px] uppercase tracking-widest font-bold">Memory Bank</span>
              </div>
              <div className="space-y-1">
                {memories.slice(0, 3).map((m, i) => (
                  <p key={i} className="text-[10px] text-gray-400 truncate">• {m}</p>
                ))}
              </div>
            </motion.div>
          )}

          <div className="h-6">
            <AnimatePresence>
              {appState === "processing" && (
                <motion.div
                  initial={{ opacity: 0, x: -20 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: -20 }}
                  className={`flex items-center gap-2 text-sm md:text-base italic font-serif ${isGhostMode ? 'text-green-400' : 'text-cyan-300/80'}`}
                >
                  <Loader2 size={16} className="animate-spin" />
                  {isGhostMode ? "Analyzing..." : "Replying..."}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>

        {/* Center Visualizer (Fixed Full Screen Background) */}
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-0">
          <Visualizer state={appState} />
        </div>

        {/* Right Column: User Status */}
        <div className="flex w-[30%] lg:w-[25%] h-full flex-col justify-center gap-4 z-10">
          <div className="h-6 flex justify-end">
            <AnimatePresence>
              {appState === "listening" && (
                <motion.div
                  initial={{ opacity: 0, x: 20 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: 20 }}
                  className="flex items-center gap-2 text-violet-300/80 text-sm md:text-base italic"
                >
                  <div className="w-2 h-2 rounded-full bg-violet-400 animate-pulse" />
                  Listening...
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>

      </main>

      {/* Controls */}
      <footer className="absolute bottom-0 left-0 w-full flex flex-col items-center justify-center pb-6 md:pb-8 z-20 shrink-0 gap-4">
        <AnimatePresence>
          {showTextInput && (
            <motion.form 
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 20 }}
              onSubmit={handleTextSubmit}
              className="w-full max-w-md flex items-center gap-2 bg-white/5 border border-white/10 rounded-full p-1 pl-4 backdrop-blur-md shadow-2xl"
            >
              <input 
                type="text"
                value={textInput}
                onChange={(e) => setTextInput(e.target.value)}
                placeholder="Type a message to Zoya..."
                className="flex-1 bg-transparent border-none outline-none text-white placeholder:text-white/30 text-sm"
                autoFocus
              />
              <button 
                type="submit"
                disabled={!textInput.trim()}
                className="p-2 rounded-full bg-violet-500 hover:bg-violet-600 disabled:opacity-50 disabled:hover:bg-violet-500 transition-colors"
              >
                <Send size={16} />
              </button>
            </motion.form>
          )}
        </AnimatePresence>

        <div className="flex items-center gap-4">
          <button
            onClick={toggleListening}
            className={`
              group relative flex items-center gap-3 px-8 py-4 rounded-full font-medium tracking-wide transition-all duration-500 shadow-2xl
              ${
                isSessionActive
                  ? isGhostMode 
                    ? "bg-green-500/20 text-green-400 border border-green-500/50 hover:bg-green-500/30"
                    : "bg-red-500/20 text-red-400 border border-red-500/50 hover:bg-red-500/30"
                  : isGhostMode
                    ? "bg-green-500 text-black border border-green-400 hover:bg-green-400 hover:scale-105"
                    : "bg-white/10 text-white border border-white/20 hover:bg-white/20 hover:scale-105"
              }
            `}
          >
            {isSessionActive ? (
              <>
                <MicOff size={20} />
                <span>End Session</span>
              </>
            ) : (
              <>
                <Mic size={20} className="group-hover:animate-bounce" />
                <span>{isGhostMode ? "Wake Zoya" : "Start Session"}</span>
              </>
            )}
          </button>
          
          {!isSessionActive && (
            <button
              onClick={() => setShowTextInput(!showTextInput)}
              className="p-4 rounded-full bg-white/5 border border-white/10 hover:bg-white/10 transition-colors shadow-2xl"
              title="Type instead"
            >
              <Keyboard size={20} className="opacity-70" />
            </button>
          )}
        </div>
      </footer>
    </div>
  </ErrorBoundary>
  );
}
