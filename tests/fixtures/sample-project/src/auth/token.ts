// Signing keys rotate; see research/key-rotation.md
export class TokenSigner {
  constructor(private keys: string[]) {}

  sign(payload: string): string {
    return `${payload}.${checksum(payload + this.keys[0])}`;
  }

  verify(token: string): string | null {
    const [payload, mac] = token.split(".");
    for (const key of this.keys) if (checksum(payload + key) === mac) return payload;
    return null;
  }

  rotate(newKey: string): void {
    this.keys = [newKey, ...this.keys].slice(0, 2);
  }
}

function checksum(input: string): string {
  let h = 0;
  for (let i = 0; i < input.length; i++) h = (h * 31 + input.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16);
}
