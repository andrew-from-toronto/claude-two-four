import { stripVTControlCharacters } from 'node:util';

export type RowKind = 'agentMessage' | 'commandExecution' | 'fileChange' | 'tool';
export type Row = { kind: RowKind; title?: string; text: string; status?: string };

const clean = (value: string) => stripVTControlCharacters(value).replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '');
const tail = (text: string, limit: number) => text.length > limit ? `…${text.slice(1 - limit)}` : text;
const limitFor = (kind: RowKind) => kind === 'agentMessage' ? 12_000 : 1_500;

/** Recent rows of one turn for the live view, in the shape the mod renders. */
export class LiveStream {
  private readonly rows = new Map<string, Row>();
  private revision = 0;

  append(id: string, delta: string): void {
    const previous = this.rows.get(id);
    this.set(id, { kind: 'agentMessage', text: (previous?.text ?? '') + delta });
  }

  set(id: string, row: Row): void {
    this.rows.set(id, { ...row, title: row.title && tail(clean(row.title), 250), text: tail(clean(row.text), limitFor(row.kind)) });
    if (this.rows.size > 30) this.rows.delete(this.rows.keys().next().value!);
    this.revision++;
  }

  snapshot() {
    const rows = Array.from(this.rows.values());
    let length = 0;
    let first = rows.length;
    while (first > 0 && length < 14_000) {
      const row = rows[--first]!;
      length += row.text.length + (row.title?.length ?? 0);
    }
    return { revision: this.revision, rows: rows.slice(first) };
  }
}
