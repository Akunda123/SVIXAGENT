export function beatThis(inputWav: string, opts?: { threshold?: number }): Promise<{ bpm: number | null; beats: number[]; count: number; downbeats: number[]; durationSec: number; frames: number }>;
