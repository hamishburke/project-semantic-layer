#!/usr/bin/env python3
"""
Minimal OpenAI-compatible embeddings server for local evaluation and development.

    pip install fastembed
    python scripts/embedding-server.py --model jinaai/jina-embeddings-v2-base-code --port 8089

Then point the plugin's "OpenAI-compatible" provider at http://127.0.0.1:8089/v1.
Binds to 127.0.0.1 only. Model weights are downloaded once by fastembed; your content never leaves the machine.
"""
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from fastembed import TextEmbedding


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="jinaai/jina-embeddings-v2-base-code")
    ap.add_argument("--port", type=int, default=8089)
    args = ap.parse_args()
    model = TextEmbedding(model_name=args.model)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):  # keep stdout quiet
            pass

        def _send(self, code: int, payload: dict) -> None:
            body = json.dumps(payload).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path.rstrip("/") in ("/v1/models", "/models"):
                self._send(200, {"data": [{"id": args.model, "object": "model"}]})
            else:
                self._send(404, {"error": "not found"})

        def do_POST(self):
            if self.path.rstrip("/") not in ("/v1/embeddings", "/embeddings"):
                self._send(404, {"error": "not found"})
                return
            req = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
            inputs = req.get("input", [])
            if isinstance(inputs, str):
                inputs = [inputs]
            vectors = [v.tolist() for v in model.embed(inputs, batch_size=16)]
            self._send(200, {
                "object": "list",
                "model": args.model,
                "data": [{"object": "embedding", "index": i, "embedding": v} for i, v in enumerate(vectors)],
            })

    print(f"Serving {args.model} on http://127.0.0.1:{args.port}/v1", flush=True)
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
