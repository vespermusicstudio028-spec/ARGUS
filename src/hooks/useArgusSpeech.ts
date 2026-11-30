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
  const [isMicActive, setIsMicActive] = useState(false);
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
  const currentInterimRef = useRef<string>('');

  // Audio nodes and visualizer
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micAnalyserRef = useRef<AnalyserNode | null>(null);

  const recognitionRef = useRef<any>(null);
  const synthRef = useRef<SpeechSynthesis | null>(null);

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
    } else if (newStatus !== 'listening' && newStatus !== 'responding') {
      setAnalyser(null);
    }
  }, []);

  // Inicializar AudioContext e microfone com ação do usuário
  const setupAudioContext = useCallback(async () => {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!audioContextRef.current || audioContextRef.current.state === 'closed') {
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
    if (window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
    
    setAnalyser(null);
    isInteractingRef.current = false;

    if (isMicActiveRef.current) {
      updateStatus('listening');
      setTimeout(() => startRecognitionSafely(), 200);
    } else {
      updateStatus('waiting');
    }
  }, [updateStatus, startRecognitionSafely]);

  // Síntese de voz rápida, fluida e 100% garantida (Web Speech API)
  const speak = useCallback((text: string, onEnd: () => void) => {
    // Para o reconhecimento de voz antes de começar a falar para evitar auto-escuta
    stopRecognitionSafely();

    if (!window.speechSynthesis) {
      console.warn('SpeechSynthesis não disponível no navegador');
      onEnd();
      return;
    }

    // Destravar o sintetizador do Chromium / Brave
    try {
      window.speechSynthesis.cancel();
      window.speechSynthesis.resume();
    } catch (e) {}

    // Limpar caracteres desnecessários (asteriscos de markdown, etc.)
    const cleanText = text
      .replace(/[*_#`~[\]()]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!cleanText) {
      onEnd();
      return;
    }

    const utterance = new SpeechSynthesisUtterance(cleanText);
    utterance.lang = language || 'pt-BR';
    utterance.rate = 1.05;
    utterance.pitch = 0.95;
    utterance.volume = 1.0;

    // Buscar a melhor voz disponível no navegador
    const voices = window.speechSynthesis.getVoices() || [];
    const langPrefix = (language || 'pt-BR').split('-')[0].toLowerCase();

    const bestVoice =
      voices.find(v => v.lang.toLowerCase().startsWith(langPrefix) && (v.name.includes('Daniel') || v.name.includes('Google') || v.name.includes('Natural') || v.name.toLowerCase().includes('male')))
      || voices.find(v => v.lang.toLowerCase().startsWith(langPrefix))
      || voices.find(v => v.lang.toLowerCase().startsWith('pt'));

    if (bestVoice) {
      utterance.voice = bestVoice;
    }

    let hasEnded = false;
    const finish = () => {
      if (hasEnded) return;
      hasEnded = true;
      onEnd();
    };

    utterance.onend = finish;
    utterance.onerror = (err) => {
      console.warn('Evento de erro na síntese:', err);
      finish();
    };

    // Timeout de segurança caso o navegador não dispare onend
    const estimatedTimeMs = Math.max(3000, (cleanText.length / 14) * 1000 + 2000);
    const safetyTimer = setTimeout(() => {
      finish();
    }, estimatedTimeMs);

    const originalOnEnd = utterance.onend;
    utterance.onend = (e) => {
      clearTimeout(safetyTimer);
      if (originalOnEnd) originalOnEnd.call(utterance, e);
    };

    // Micro-delay de 50ms para garantir destravamento após cancel()
    setTimeout(() => {
      try {
        window.speechSynthesis.speak(utterance);
      } catch (e) {
        console.warn('Erro ao chamar speak():', e);
        finish();
      }
    }, 50);
  }, [language, stopRecognitionSafely]);

  // Processar fala do usuário e enviar para a IA
  const handleUserSpeech = useCallback(async (transcript: string) => {
    if (!transcript || !transcript.trim()) return;

    isInteractingRef.current = true;
    stopRecognitionSafely();
    setInterimText('');
    accumulatedTextRef.current = '';
    currentInterimRef.current = '';

    const lowerTranscript = transcript.toLowerCase();
    const cleanTranscript = lowerTranscript.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

    // Comandos de modo de espera / acordar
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

      // Mostra a resposta no chat visual imediatamente
      if (onMessageAi) onMessageAi(reply);
      
      // Reproduz a resposta por voz imediatamente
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

  // Configuração inicial do SpeechRecognition
  useEffect(() => {
    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognition) {
      console.warn('Speech Recognition não é suportado nativamente neste navegador.');
      setHasBrowserSupport(false);
      return;
    }

    const recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = language || 'pt-BR';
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

      if (finalTranscript.trim()) {
        accumulatedTextRef.current = (accumulatedTextRef.current + ' ' + finalTranscript).trim();
      }
      currentInterimRef.current = interimTranscript;

      const liveText = (accumulatedTextRef.current + ' ' + currentInterimRef.current).trim();
      if (liveText) {
        setInterimText(liveText);
      }

      // Reinicia o timer de silêncio a cada som detectado
      if (speechTimeoutRef.current) clearTimeout(speechTimeoutRef.current);

      // Se houver qualquer conteúdo falado com pelo menos 2 caracteres, dispara envio após 1.3s de silêncio
      if (liveText.length >= 2) {
        speechTimeoutRef.current = setTimeout(() => {
          const fullMessage = (accumulatedTextRef.current + ' ' + currentInterimRef.current).trim();
          if (fullMessage && !isInteractingRef.current) {
            accumulatedTextRef.current = '';
            currentInterimRef.current = '';
            setInterimText('');
            handleUserSpeech(fullMessage);
          }
        }, 1300); // 1.3 segundos de silêncio = envia a pergunta para o ARGUS!
      }
    };

    recognition.onerror = (event: any) => {
      if (event.error === 'no-speech') {
        return;
      }

      console.warn('Speech Recognition Event Error:', event.error);

      if (event.error === 'not-allowed') {
        isRecognizingRef.current = false;
        setMicError('Permissão necessária: clique no ícone de microfone ao lado de localhost:3001 na barra de endereço e escolha "Permitir".');
      } else if (event.error === 'network') {
        setMicError('Aviso Brave: ative o serviço de reconhecimento em brave://settings/privacy ou digite seu comando.');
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

    // Carregar vozes do navegador
    if (window.speechSynthesis && window.speechSynthesis.onvoiceschanged !== undefined) {
      window.speechSynthesis.onvoiceschanged = () => {
        window.speechSynthesis.getVoices();
      };
    }

    return () => {
      stopRecognitionSafely();
      if (speechTimeoutRef.current) clearTimeout(speechTimeoutRef.current);
    };
  }, [handleUserSpeech, language, startRecognitionSafely, stopRecognitionSafely, updateStatus]);

  // Alternar Microfone através de clique direto do usuário (Garante User Gesture síncrono)
  const toggleMic = useCallback(() => {
    if (isMicActiveRef.current) {
      // Desativar microfone
      setIsMicActive(false);
      isMicActiveRef.current = false;
      stopRecognitionSafely();
      updateStatus('waiting');
      setInterimText('');
      accumulatedTextRef.current = '';
      currentInterimRef.current = '';
    } else {
      // Ativar microfone IMEDIATAMENTE
      setIsMicActive(true);
      isMicActiveRef.current = true;
      setMicError(null);
      updateStatus('listening');

      // 1. Destravar AudioContext de forma síncrona
      try {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        if (!audioContextRef.current || audioContextRef.current.state === 'closed') {
          if (AudioCtx) audioContextRef.current = new AudioCtx();
        }
        if (audioContextRef.current && audioContextRef.current.state === 'suspended') {
          audioContextRef.current.resume();
        }
      } catch (e) {}

      // 2. Destravar SpeechRecognition na mesma pilha de execução do clique
      try {
        if (recognitionRef.current) {
          recognitionRef.current.start();
          isRecognizingRef.current = true;
        }
      } catch (e: any) {
        if (e.name === 'InvalidStateError') {
          isRecognizingRef.current = true;
        } else {
          console.warn('SpeechRecognition start error:', e);
        }
      }

      // 3. Capturar stream do microfone para o visualizador de ondas holográficas
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        navigator.mediaDevices.getUserMedia({ audio: true })
          .then((stream) => {
            micStreamRef.current = stream;
            if (audioContextRef.current) {
              const source = audioContextRef.current.createMediaStreamSource(stream);
              const micAnalyser = audioContextRef.current.createAnalyser();
              micAnalyser.fftSize = 256;
              source.connect(micAnalyser);
              micAnalyserRef.current = micAnalyser;
              if (isMicActiveRef.current) {
                setAnalyser(micAnalyser);
              }
            }
            setMicError(null);
          })
          .catch((err) => {
            console.warn('Microphone stream permission note:', err);
            // Se o usuário ainda não permitiu nas permissões do site:
            setMicError('Clique no ícone de microfone/cadeado na barra de endereço (ao lado de localhost:3001) e clique em "Permitir".');
          });
      }
    }
  }, [stopRecognitionSafely, updateStatus]);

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
