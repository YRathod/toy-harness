from __future__ import annotations

import argparse
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig

DEFAULT_MODEL = Path(r"C:\dev\github\model-training\models\Qwen2.5-7B-Instruct")


class ModelServer(HTTPServer):
    def __init__(self, address: tuple[str, int], model_path: Path):
        super().__init__(address, RequestHandler)
        self.model_name = model_path.name
        print(f"Loading {model_path} in 4-bit...", flush=True)
        self.tokenizer = AutoTokenizer.from_pretrained(
            model_path, local_files_only=True
        )
        if self.tokenizer.pad_token is None:
            self.tokenizer.pad_token = self.tokenizer.eos_token
        self.model = AutoModelForCausalLM.from_pretrained(
            model_path,
            dtype=torch.bfloat16,
            device_map="auto",
            local_files_only=True,
            quantization_config=BitsAndBytesConfig(
                load_in_4bit=True,
                bnb_4bit_quant_type="nf4",
                bnb_4bit_compute_dtype=torch.bfloat16,
                bnb_4bit_use_double_quant=True,
            ),
        )
        self.model.eval()
        print(f"Loaded {self.model_name}", flush=True)

    def generate(
        self,
        messages: list[dict],
        tools: list[dict] | None,
        max_new_tokens: int,
        temperature: float,
    ) -> dict:
        rendered = self.tokenizer.apply_chat_template(
            messages,
            tools=tools or None,
            tokenize=False,
            add_generation_prompt=True,
        )
        inputs = self.tokenizer(rendered, return_tensors="pt").to(self.model.device)
        generation = {
            "max_new_tokens": max_new_tokens,
            "pad_token_id": self.tokenizer.pad_token_id,
            "do_sample": temperature > 0,
        }
        if temperature > 0:
            generation["temperature"] = temperature

        with torch.inference_mode():
            output = self.model.generate(**inputs, **generation)

        input_count = inputs["input_ids"].shape[-1]
        new_tokens = output[0, input_count:]
        return {
            "text": self.tokenizer.decode(new_tokens, skip_special_tokens=True).strip(),
            "model": self.model_name,
            "usage": {
                "input_tokens": input_count,
                "output_tokens": len(new_tokens),
            },
        }


class RequestHandler(BaseHTTPRequestHandler):
    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path == "/health":
            self.send_json(200, {"status": "ok", "model": self.server.model_name})
        else:
            self.send_json(404, {"error": "Not found"})

    def do_POST(self) -> None:
        if self.path != "/generate":
            self.send_json(404, {"error": "Not found"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length > 4_000_000:
                raise ValueError("Request is too large")
            payload = json.loads(self.rfile.read(length))
            messages = payload.get("messages")
            if not isinstance(messages, list) or not messages:
                raise ValueError("messages must be a non-empty array")
            tools = payload.get("tools")
            if tools is not None and not isinstance(tools, list):
                raise ValueError("tools must be an array")
            max_new_tokens = int(payload.get("max_new_tokens", 1024))
            temperature = float(payload.get("temperature", 0.2))
            if not 1 <= max_new_tokens <= 4096:
                raise ValueError("max_new_tokens must be between 1 and 4096")
            if not 0 <= temperature <= 2:
                raise ValueError("temperature must be between 0 and 2")
        except (ValueError, TypeError, KeyError, json.JSONDecodeError) as error:
            self.send_json(400, {"error": str(error)})
            return

        try:
            result = self.server.generate(messages, tools, max_new_tokens, temperature)
            self.send_json(200, result)
        except Exception as error:
            self.send_json(500, {"error": str(error)})


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", type=Path, default=DEFAULT_MODEL)
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()

    if not args.model.is_dir():
        parser.error(f"Model directory not found: {args.model}")

    server = ModelServer(("127.0.0.1", args.port), args.model)
    print(f"Listening on http://127.0.0.1:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
