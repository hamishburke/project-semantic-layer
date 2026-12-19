/**
 * Exact cosine search over L2-normalised vectors, one instance per embedding space.
 * Rows are stored contiguously in a Float32Array; removal swaps the last row in.
 */
export class VectorSpace {
  private data: Float32Array;
  private ids: string[] = [];
  private hashes: string[] = [];
  private pos = new Map<string, number>();

  constructor(readonly key: string, readonly dims: number, capacity = 256) {
    this.data = new Float32Array(dims * capacity);
  }

  get size(): number {
    return this.ids.length;
  }

  has(id: string, hash?: string): boolean {
    const i = this.pos.get(id);
    return i !== undefined && (hash === undefined || this.hashes[i] === hash);
  }

  hashOf(id: string): string | undefined {
    const i = this.pos.get(id);
    return i === undefined ? undefined : this.hashes[i];
  }

  keys(): string[] {
    return [...this.ids];
  }

  get(id: string): Float32Array | undefined {
    const i = this.pos.get(id);
    return i === undefined ? undefined : this.data.subarray(i * this.dims, (i + 1) * this.dims);
  }

  upsert(id: string, hash: string, vector: Float32Array): void {
    if (vector.length !== this.dims) throw new Error(`Vector has ${vector.length} dims, space ${this.key} expects ${this.dims}`);
    let i = this.pos.get(id);
    if (i === undefined) {
      i = this.ids.length;
      if ((i + 1) * this.dims > this.data.length) {
        const grown = new Float32Array(Math.max(this.data.length * 2, (i + 1) * this.dims));
        grown.set(this.data);
        this.data = grown;
      }
      this.ids.push(id);
      this.hashes.push(hash);
      this.pos.set(id, i);
    } else this.hashes[i] = hash;
    this.data.set(vector, i * this.dims);
  }

  remove(id: string): void {
    const i = this.pos.get(id);
    if (i === undefined) return;
    const last = this.ids.length - 1;
    if (i !== last) {
      this.data.copyWithin(i * this.dims, last * this.dims, (last + 1) * this.dims);
      this.ids[i] = this.ids[last];
      this.hashes[i] = this.hashes[last];
      this.pos.set(this.ids[i], i);
    }
    this.ids.pop();
    this.hashes.pop();
    this.pos.delete(id);
  }

  /** Top-k by cosine similarity (dot product of unit vectors). */
  search(query: Float32Array, k: number, accept?: (id: string) => boolean): { id: string; score: number }[] {
    const d = this.dims;
    const top: { id: string; score: number }[] = [];
    let min = -Infinity;
    for (let r = 0; r < this.ids.length; r++) {
      const id = this.ids[r];
      if (accept && !accept(id)) continue;
      let s = 0;
      const off = r * d;
      for (let j = 0; j < d; j++) s += this.data[off + j] * query[j];
      if (top.length < k) {
        top.push({ id, score: s });
        if (top.length === k) {
          top.sort((a, b) => b.score - a.score);
          min = top[k - 1].score;
        }
      } else if (s > min) {
        top[k - 1] = { id, score: s };
        top.sort((a, b) => b.score - a.score);
        min = top[k - 1].score;
      }
    }
    return top.sort((a, b) => b.score - a.score);
  }

  serialize(): { header: { key: string; dims: number; ids: string[]; hashes: string[] }; data: ArrayBuffer } {
    const used = this.data.slice(0, this.ids.length * this.dims);
    return { header: { key: this.key, dims: this.dims, ids: [...this.ids], hashes: [...this.hashes] }, data: used.buffer };
  }

  static deserialize(header: { key: string; dims: number; ids: string[]; hashes: string[] }, data: ArrayBuffer): VectorSpace {
    const v = new VectorSpace(header.key, header.dims, Math.max(header.ids.length, 1));
    const arr = new Float32Array(data);
    if (arr.length !== header.ids.length * header.dims) throw new Error("Vector file does not match its header");
    v.data.set(arr);
    v.ids = [...header.ids];
    v.hashes = [...header.hashes];
    header.ids.forEach((id, i) => v.pos.set(id, i));
    return v;
  }
}
