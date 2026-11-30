import { useState, useEffect, useRef, useCallback } from 'react';
import { AiStatus, ArgusLanguage } from '../types';
import { getSafeUUID, getSafeLocalStorage, setSafeLocalStorage } from '../lib/utils';

interface UseArgusSpeechProps {
  onMessageUser?: (msg: string) => void;
  onMessageAi?: (msg: string) => void;
  language?: ArgusLanguage;
}

export function useArgusSpeech({ onMessageUser, onMessageAi, language = 'pt-BR' }: UseArgusSpeechProps = {}) {
  const [status, setStatus] = useState<AiStatus>('waiting');
  const [isMicActive, setIsMicActive] = useState(false); // Inicia inativo até clique do usuário ou permissão
  const [hasBrowserSupport, setHasBrowserSupport] = useState(true);
  const [sessionId, setSessionId] = useState<string>('');
  const [isStandby, setIsStandby] = useState(false);
  const [interimText, setInterimText] = useState<string>('');
  const [micError, setMicError] = useState<string | null>(null);

  const isStandbyRef = useRef(false);
  const isMicActiveRef = useRef(false);
  const isInteractingRef = useRef(false);
  const isRecognizingRef = useRef(false);
  const speechTimeoutRef = useRef<any>(null);
  const accumulatedTextRef = useRef<string>('');

  // Audio nodes and contexts
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const currentSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const ttsAnalyserRef = useRef<AnalyserNode | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micAnalyserRef = useRef<AnalyserNode | null>(null);

  const recognitionRef = useRef<any>(null);
  const synthRef = useRef<SpeechSynthesis | null>(null);
  const argusVoiceRef = useRef<SpeechSynthesisVoice | null>(null);

  // Sincronizar ref de estado ativo do microfone
  useEffect(() => {
    isMicActiveRef.current = isMicActive;
  }, [isMicActive]);

  // Inicializar Session ID
  useEffect(() => {
    let savedId = getSafeLocalStorage('argus_session_id');
    if (!savedId) {
      savedId = getSafeUUID();
      setSafeLocalStorage('argus_session_id', savedId);
    }
    setSessionId(savedId || '');
  }, []);

  const updateStatus = useCallback((newStatus: AiStatus) => {
    setStatus(newStatus);
    if (newStatus === 'listening' && micAnalyserRef.current) {
      setAnalyser(micAnalyserRef.current);
    } else if (newStatus === 'responding' && ttsAnalyserRef.current) {
      setAnalyser(ttsAnalyserRef.current);
    } else if (newStatus !== 'listening' && newStatus !== 'responding') {
      setAnalyser(null);
    }
  }, []);

  // Inicializar AudioContext e microfone apenas com ação do usuário
  const setupAudioContext = useCallback(async () => {
    try {
      if (!audioContextRef.current || audioContextRef.current.state === 'closed') {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        if (AudioCtx) {
          audioContextRef.current = new AudioCtx();
        }
      }
      if (audioContextRef.current && audioContextRef.current.state === 'suspended') {
        await audioContextRef.current.resume();
      }

      if (!micStreamRef.current) {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        micStreamRef.current = stream;

        if (audioContextRef.current) {
          const source = audioContextRef.current.createMediaStreamSource(stream);
          const micAnalyser = audioContextRef.current.createAnalyser();
          micAnalyser.fftSize = 256;
          source.connect(micAnalyser);
          micAnalyserRef.current = micAnalyser;
          if (status === 'listening') {
            setAnalyser(micAnalyser);
          }
        }
      }
      setMicError(null);
      return true;
    } catch (err: any) {
      console.warn('Erro ao obter microfone:', err);
      setMicError('Acesso ao microfone negado ou não disponível. Clique no ícone de cadeado do navegador para permitir.');
      return false;
    }
  }, [status]);

  // Função segura para iniciar reconhecimento
  const startRecognitionSafely = useCallback(() => {
    if (!recognitionRef.current || !isMicActiveRef.current || isInteractingRef.current) {
      return;
    }
    if (isRecognizingRef.current) {
      return;
    }

    try {
      recognitionRef.current.start();
      isRecognizingRef.current = true;
      updateStatus('listening');
    } catch (e: any) {
      // Se já estiver rodando, apenas sincroniza a flag
      if (e.name === 'InvalidStateError') {
        isRecognizingRef.current = true;
        updateStatus('listening');
      } else {
        console.warn('Não foi possível iniciar reconhecimento:', e);
      }
    }
  }, [updateStatus]);

  // Função segura para pausar reconhecimento
  const stopRecognitionSafely = useCallback(() => {
    if (!recognitionRef.current) return;
    try {
      isRecognizingRef.current = false;
      recognitionRef.current.stop();
    } catch (e) {
      // Ignora erro ao parar
    }
  }, []);

  // Interromper fala do ARGUS
  const interruptSpeaking = useCallback(() => {
    if (currentSourceRef.current) {
      try {
        currentSourceRef.current.stop();
      } catch (e) {}
      currentSourceRef.current = null;
    }
    if (synthRef.current) {
      synthRef.current.cancel();
    }
    
    setAnalyser(null);
    isInteractingRef.current = false;

    if (isMicActiveRef.current) {
      updateStatus('listening');
      setTimeout(() => startRecognitionSafely(), 150);
    } else {
      updateStatus('waiting');
    }
  }, [updateStatus, startRecognitionSafely]);

  // PCM Decoder helper
  const pcmToAudioBuffer = useCallback((base64: string, sampleRate: number = 24000): AudioBuffer | null => {
    try {
      const binaryStr = atob(base64);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) {
        bytes[i] = binaryStr.charCodeAt(i);
      }
      const int16 = new Int16Array(bytes.buffer);
      const float32 = new Float32Array(int16.length);
      for (let i = 0; i < int16.length; i++) {
        float32[i] = int16[i] / 32768.0;
      }

      if (!audioContextRef.current || audioContextRef.current.state === 'closed') {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        audioContextRef.current = new AudioCtx({ sampleRate });
      }
      
      const audioBuffer = audioContextRef.current.createBuffer(1, float32.length, sampleRate);
      audioBuffer.getChannelData(0).set(float32);
      return audioBuffer;
    } catch (e) {
      console.error('PCM decode error:', e);
      return null;
    }
  }, []);

  // Síntese de voz nativa do navegador (Fallback rápido e confiável)
  const speakBrowserFallback = useCallback((text: string, onEnd: () => void) => {
    if (!synthRef.current) {
      onEnd();
      return;
    }
    
    synthRef.current.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    if (argusVoiceRef.current) {
      utterance.voice = argusVoiceRef.current;
      utterance.lang = language;
    }
    utterance.pitch = 0.9;
    utterance.rate = 1.05;
    utterance.volume = 1.0;
    
    utterance.onend = () => onEnd();
    utterance.onerror = (e) => {
      console.warn('Erro na síntese do navegador:', e);
      onEnd();
    };

    synthRef.current.speak(utterance);
  }, [language]);

  // Função principal de fala do ARGUS
  const speak = useCallback(async (text: string, onEnd: () => void) => {
    // Para o reconhecimento antes de começar a falar para evitar auto-escuta
    stopRecognitionSafely();

    if (currentSourceRef.current) {
      try {
        currentSourceRef.current.stop();
      } catch (e) {}
      currentSourceRef.current = null;
    }
    if (synthRef.current) synthRef.current.cancel();

    let finished = false;
    const handleDone = () => {
      if (finished) return;
      finished = true;
      currentSourceRef.current = null;
      setAnalyser(null);
      onEnd();
    };

    try {
      // Timeout de segurança: se a API neural demorar mais de 3 segundos, usa o navegador
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3500);

      const res = await fetch('/api/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, language }),
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (!res.ok) throw new Error('Neural TTS indisponível');

      const data = await res.json();
      if (!data.audio) throw new Error('Sem áudio na resposta');

      let sampleRate = 24000;
      if (data.mimeType) {
        const rateMatch = data.mimeType.match(/rate=(\d+)/);
        if (rateMatch) sampleRate = parseInt(rateMatch[1]);
      }

      const audioBuffer = pcmToAudioBuffer(data.audio, sampleRate);
      if (!audioBuffer) throw new Error('Falha na decodificação PCM');

      if (!audioContextRef.current || audioContextRef.current.state === 'closed') {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        audioContextRef.current = new AudioCtx({ sampleRate });
      }

      if (audioContextRef.current.state === 'suspended') {
        await audioContextRef.current.resume();
      }

      if (!ttsAnalyserRef.current) {
        const ttsAnalyser = audioContextRef.current.createAnalyser();
        ttsAnalyser.fftSize = 256;
        ttsAnalyserRef.current = ttsAnalyser;
      }

      const source = audioContextRef.current.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(ttsAnalyserRef.current);
      ttsAnalyserRef.current.connect(audioContextRef.current.destination);
      
      setAnalyser(ttsAnalyserRef.current);

      source.onended = () => handleDone();
      currentSourceRef.current = source;
      source.start(0);

    } catch (error) {
      // Fallback transparente e instantâneo com síntese nativa do navegador
      speakBrowserFallback(text, () => handleDone());
    }
  }, [language, pcmToAudioBuffer, speakBrowserFallback, stopRecognitionSafely]);

  // Processar fala do usuário
  const handleUserSpeech = useCallback(async (transcript: string) => {
    if (!transcript || !transcript.trim()) return;

    isInteractingRef.current = true;
    stopRecognitionSafely();
    setInterimText('');
    accumulatedTextRef.current = '';

    const lowerTranscript = transcript.toLowerCase();
    const cleanTranscript = lowerTranscript.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

    // Verificação de comando para acordar / modo standby
    if (isStandbyRef.current) {
      if (cleanTranscript.includes('argus') || cleanTranscript.includes('argos') || cleanTranscript.includes('acordar') || cleanTranscript.includes('ola')) {
        setIsStandby(false);
        isStandbyRef.current = false;
        
        const wakeMsg = language.startsWith('pt') ? 'Sistema online. Como posso ajudar, senhor?' : 'System online. How may I assist you?';
        updateStatus('responding');
        speak(wakeMsg, () => {
          isInteractingRef.current = false;
          updateStatus(isMicActiveRef.current ? 'listening' : 'waiting');
          if (isMicActiveRef.current) {
            setTimeout(() => startRecognitionSafely(), 300);
          }
        });
        return;
      } else {
        isInteractingRef.current = false;
        setTimeout(() => {
          if (isMicActiveRef.current) startRecognitionSafely();
        }, 300);
        return;
      }
    } else {
      const standbyKeywords = [
        'fique quieto', 'silencio', 'calar a boca', 'durma', 'desligar', 
        'modo de espera', 'standby', 'descansar', 'vai dormir', 
        'stop talking', 'be quiet', 'nao fale mais'
      ];
      
      if (standbyKeywords.some(keyword => cleanTranscript.includes(keyword))) {
        setIsStandby(true);
        isStandbyRef.current = true;
        
        const standbyMsg = language.startsWith('pt') 
          ? 'Entrando em modo de espera. Basta me chamar pelo nome quando precisar.' 
          : 'Entering standby mode. Call my name when you require assistance.';
        updateStatus('responding');
        speak(standbyMsg, () => {
          isInteractingRef.current = false;
          updateStatus('standby');
        });
        return;
      }
    }

    updateStatus('processing');
    if (onMessageUser) onMessageUser(transcript);

    try {
      updateStatus('analyzing');
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          message: transcript,
          language,
          sessionId: sessionId || 'default'
        })
      });

      const data = await res.json();

      if (res.status === 403 || data.limitReached) {
        const reply = data.reply || (language.startsWith('pt') 
          ? 'Limite atingido no plano atual, senhor.' 
          : 'Plan limit reached, sir.');
        
        if (onMessageAi) onMessageAi(reply);
        updateStatus('error');
        speak(reply, () => {
          isInteractingRef.current = false;
          updateStatus('waiting');
        });
        return;
      }

      if (!res.ok) throw new Error(data.error || 'Erro na API');

      const rawReply = data.reply || 'Sem resposta do servidor.';
      const reply = rawReply.replace(/\*+/g, '').trim();

      if (onMessageAi) onMessageAi(reply);
      
      updateStatus('responding');
      speak(reply, () => {
        isInteractingRef.current = false;
        if (isMicActiveRef.current) {
          updateStatus('listening');
          setTimeout(() => startRecognitionSafely(), 400);
        } else {
          updateStatus('waiting');
        }
      });
      
    } catch (error) {
      console.error(error);
      const errorMsg = 'Perdão, senhor, estou com instabilidade. Tente novamente em instantes.';
      updateStatus('error');
      
      speak(errorMsg, () => {
        isInteractingRef.current = false;
        if (isMicActiveRef.current) {
          updateStatus('listening');
          setTimeout(() => startRecognitionSafely(), 400);
        } else {
          updateStatus('waiting');
        }
      });
    }
  }, [language, onMessageUser, onMessageAi, sessionId, speak, startRecognitionSafely, stopRecognitionSafely, updateStatus]);

  // Configuração inicial do SpeechRecognition e síntese
  useEffect(() => {
    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognition) {
      console.warn('Speech Recognition não é suportado nativamente neste navegador.');
      setHasBrowserSupport(false);
      return;
    }

    const recognition = new SpeechRecognition();
    recognition.continuous = true; // Reconhecimento contínuo sem cortes
    recognition.interimResults = true; // Captura de voz em tempo real
    recognition.lang = language;
    recognition.maxAlternatives = 1;
    
    recognition.onstart = () => {
      isRecognizingRef.current = true;
      if (!isInteractingRef.current) {
        updateStatus('listening');
      }
    };

    recognition.onresult = (event: any) => {
      let finalTranscript = '';
      let interimTranscript = '';

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const transcriptPart = event.results[i][0].transcript;
        if (event.results[i].isFinal) {
          finalTranscript += transcriptPart + ' ';
        } else {
          interimTranscript += transcriptPart;
        }
      }

      if (interimTranscript) {
        setInterimText(interimTranscript);
      }

      if (finalTranscript.trim()) {
        accumulatedTextRef.current = (accumulatedTextRef.current + ' ' + finalTranscript).trim();
        setInterimText(accumulatedTextRef.current);

        // Aguarda 1.2s de pausa após a fala final para disparar o comando
        if (speechTimeoutRef.current) clearTimeout(speechTimeoutRef.current);
        speechTimeoutRef.current = setTimeout(() => {
          const fullMessage = accumulatedTextRef.current.trim();
          if (fullMessage) {
            handleUserSpeech(fullMessage);
          }
        }, 1200);
      }
    };

    recognition.onerror = (event: any) => {
      // Ignora 'no-speech' (silêncio normal do usuário)
      if (event.error === 'no-speech') {
        return;
      }

      console.warn('Speech Recognition Event Error:', event.error);

      if (event.error === 'not-allowed') {
        setIsMicActive(false);
        isRecognizingRef.current = false;
        updateStatus('waiting');
        setMicError('Microfone bloqueado. Permita o microfone no navegador para falar com o ARGUS.');
      } else if (event.error === 'network') {
        // No Brave, se a Google Speech API estiver desativada:
        setMicError('No Brave, certifique-se de que o microfone está permitido e os serviços de voz estão ativos.');
      }
    };

    recognition.onend = () => {
      isRecognizingRef.current = false;

      // Se o microfone ainda deve estar ativo e não estamos respondendo, reinicia suavemente
      if (isMicActiveRef.current && !isInteractingRef.current) {
        setTimeout(() => {
          if (isMicActiveRef.current && !isInteractingRef.current && !isRecognizingRef.current) {
            startRecognitionSafely();
          }
        }, 300);
      }
    };

    recognitionRef.current = recognition;
    synthRef.current = window.speechSynthesis || null;

    // Configurar vozes para síntese
    const setVoice = () => {
      const voices = synthRef.current?.getVoices() || [];
      let targetVoice: SpeechSynthesisVoice | undefined;

      if (language.startsWith('pt')) {
        targetVoice = voices.find(v => v.lang.startsWith('pt') && (v.name.includes('Daniel') || v.name.toLowerCase().includes('male') || v.name.includes('Google')))
                    || voices.find(v => v.lang.startsWith('pt'));
      } else if (language.startsWith('en')) {
        targetVoice = voices.find(v => (v.name.includes('Natural') || v.name.includes('Google')) && v.lang.startsWith('en-GB'))
                    || voices.find(v => v.lang.startsWith('en'));
      }

      if (targetVoice) {
        argusVoiceRef.current = targetVoice;
      }
    };

    if (window.speechSynthesis && window.speechSynthesis.onvoiceschanged !== undefined) {
      window.speechSynthesis.onvoiceschanged = setVoice;
    }
    setVoice();

    return () => {
      stopRecognitionSafely();
      if (speechTimeoutRef.current) clearTimeout(speechTimeoutRef.current);
    };
  }, [handleUserSpeech, language, startRecognitionSafely, stopRecognitionSafely, updateStatus]);

  // Alternar Microfone através de clique do usuário (Garante permissão e contexto de áudio)
  const toggleMic = async () => {
    if (isMicActive) {
      setIsMicActive(false);
      isMicActiveRef.current = false;
      stopRecognitionSafely();
      updateStatus('waiting');
      setInterimText('');
      accumulatedTextRef.current = '';
    } else {
      const granted = await setupAudioContext();
      if (granted) {
        setIsMicActive(true);
        isMicActiveRef.current = true;
        updateStatus('listening');
        setTimeout(() => startRecognitionSafely(), 200);
      }
    }
  };

  const resetSession = async () => {
    try {
      await fetch('/api/chat/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId })
      });
    } catch (e) {
      console.error('Falha ao resetar sessão', e);
    }
  };

  const sendTextMessage = (text: string) => {
    handleUserSpeech(text);
  };

  return {
    status: isStandby ? ('standby' as AiStatus) : status,
    isMicActive,
    toggleMic,
    hasBrowserSupport,
    sendTextMessage,
    resetSession,
    isStandby,
    analyser,
    interimText,
    micError,
    interruptSpeaking
  };
}
