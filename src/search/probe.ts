import { allNoteContents } from '../storage/note-contents.js';

export interface ProbeResult {
  phrase_notes: number;
  corpus_notes: number;
  note: string;
}

/**
 * Answer the one question a ranked search cannot: did the original phrase
 * literally appear anywhere in the corpus? Binary-gram search can "hit" without
 * the phrase existing, and an empty result must not be read as "not in the vault".
 */
export function probeCorpus(query: string, hits: number): ProbeResult {
  const probe = query.replace(/\s+/g, '').toLowerCase();
  const contents = allNoteContents();
  let phraseNotes = 0;
  for (const content of contents) {
    if ((content ?? '').replace(/\s+/g, '').toLowerCase().includes(probe)) phraseNotes++;
  }
  const corpusNotes = contents.length;
  const notes: string[] = [];
  if (hits === 0) {
    notes.push(
      `没有命中（${corpusNotes} 篇）。注意这只说明**这次没搜到**，不等于库里没有：` +
        '笔记通常记的是出错时的现象与解法，未必写了「我当时想做什么」。' +
        '换个角度再检索一次：把任务语言换成你看到的**具体报错文案、报错码、工具名或文件名**；仍然为空再当作没记录过。',
    );
  } else if (phraseNotes === 0) {
    notes.push(
      `原串「${query}」在 ${corpusNotes} 篇笔记里一处也没有出现；下面是按检索排序得到的模糊命中——` +
        '它们可能正好是你要找的那篇（笔记没记录你这种说法，但记录了同一个问题），也可能是无关结果，必须打开原文确认后再使用。',
    );
  } else if (phraseNotes <= 3) {
    notes.push(`原串「${query}」只在 ${phraseNotes} 篇里出现过，前几条大概率就是它。`);
  } else {
    notes.push(
      `原串「${query}」在 ${phraseNotes} 篇里都出现过，命中比较分散，按分数取前几条；` +
        '这几条不一定就是你要的，看标题与摘要再定。',
    );
  }
  return { phrase_notes: phraseNotes, corpus_notes: corpusNotes, note: notes.join(' ') };
}
