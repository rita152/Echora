import { useCallback, useEffect, useRef, useState } from 'react';

interface RecognitionEvent {
  resultIndex: number;
  results: ArrayLike<{
    isFinal: boolean;
    0: { transcript: string };
  }>;
}

interface Recognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { error: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type RecognitionConstructor = new () => Recognition;

function recognitionConstructor(): RecognitionConstructor | null {
  const candidate = window as typeof window & {
    SpeechRecognition?: RecognitionConstructor;
    webkitSpeechRecognition?: RecognitionConstructor;
  };
  return candidate.SpeechRecognition ?? candidate.webkitSpeechRecognition ?? null;
}

export function useDictation(
  onText: (text: string) => void,
  onError: (message: string) => void,
): { recording: boolean; toggle(): void } {
  const [recording, setRecording] = useState(false);
  const recognition = useRef<Recognition | null>(null);
  const textHandler = useRef(onText);
  const errorHandler = useRef(onError);
  textHandler.current = onText;
  errorHandler.current = onError;

  const toggle = useCallback(() => {
    if (recognition.current) {
      recognition.current.stop();
      return;
    }
    const Constructor = recognitionConstructor();
    if (!Constructor) {
      errorHandler.current('Speech recognition is unavailable in this runtime.');
      return;
    }
    const instance = new Constructor();
    recognition.current = instance;
    instance.continuous = true;
    instance.interimResults = false;
    instance.lang = document.documentElement.lang || navigator.language || 'en-US';
    instance.onresult = event => {
      const finalParts: string[] = [];
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        if (!result?.isFinal) continue;
        const transcript = result[0]?.transcript.trim();
        if (transcript) finalParts.push(transcript);
      }
      if (finalParts.length) textHandler.current(finalParts.join(' '));
    };
    instance.onerror = event => {
      const reason = event.error === 'not-allowed'
        ? 'Microphone access was denied. Allow Echora to use the microphone in System Settings.'
        : event.message || event.error;
      errorHandler.current(reason);
    };
    instance.onend = () => {
      recognition.current = null;
      setRecording(false);
    };
    try {
      instance.start();
      setRecording(true);
    } catch (cause) {
      recognition.current = null;
      setRecording(false);
      errorHandler.current(String(cause));
    }
  }, []);

  useEffect(() => () => {
    recognition.current?.abort();
    recognition.current = null;
  }, []);

  return { recording, toggle };
}
