import { useCallback, useRef, useState } from 'react';
import {
  createPastedTextCard,
  shouldCollapsePasteToCard,
  updatePastedTextCard,
  type PastedTextCard,
} from './composerPastedText';

/**
 * Manages collapsed long-paste plain-text cards inside Composer
 * (`docs/design/user-message-and-composer.md` §5.3).
 */
export function useComposerPastedTexts(options: {
  fullscreen: boolean;
  insertAtCaret: (snippet: string) => void;
}) {
  const [cards, setCards] = useState<PastedTextCard[]>([]);
  const cardsRef = useRef<PastedTextCard[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);

  const updateCards = useCallback((next: PastedTextCard[] | ((current: PastedTextCard[]) => PastedTextCard[])) => {
    setCards((current) => {
      const resolved = typeof next === 'function' ? next(current) : next;
      cardsRef.current = resolved;
      return resolved;
    });
  }, []);

  const captureLongPaste = useCallback((plainText: string): boolean => {
    if (!shouldCollapsePasteToCard(plainText, { fullscreen: options.fullscreen })) return false;
    const card = createPastedTextCard(plainText);
    updateCards((current) => [...current, card]);
    return true;
  }, [options.fullscreen, updateCards]);

  const removeCard = useCallback((id: string) => {
    updateCards((current) => current.filter((item) => item.id !== id));
    setEditingId((current) => (current === id ? null : current));
  }, [updateCards]);

  const saveCard = useCallback((id: string, nextText: string) => {
    if (!nextText.trim()) {
      removeCard(id);
      return;
    }
    updateCards((current) => current.map((item) => (item.id === id ? updatePastedTextCard(item, nextText) : item)));
  }, [removeCard, updateCards]);

  const convertToBody = useCallback((id: string) => {
    const target = cardsRef.current.find((item) => item.id === id);
    if (!target) return;
    removeCard(id);
    options.insertAtCaret(target.text);
  }, [options, removeCard]);

  const editingCard = editingId ? cards.find((item) => item.id === editingId) : undefined;

  return {
    cards,
    cardsRef,
    updateCards,
    captureLongPaste,
    removeCard,
    saveCard,
    convertToBody,
    editingCard,
    openEditor: (id: string) => setEditingId(id),
    closeEditor: () => setEditingId(null),
  };
}
