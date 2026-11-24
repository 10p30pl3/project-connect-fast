import asyncio
import time
import os
import threading
import numpy as np
from concurrent.futures import ThreadPoolExecutor
from typing import List

AMD_INITIAL_PROMPT_PT = (
    "Alô, quem fala, pois não, quem é, pode falar, com quem deseja falar. "
    "Caixa postal, deixe seu recado após o sinal, não posso atender agora. "
    "O número chamado não existe, está desligado ou fora da área de cobertura."
)

CONVERSATIONAL_PROMPT_PT = (
    "Voll, Voll Solutions, Voll 360, WhatsApp Business API, atendimento ao cliente, "
    "atendimento digital, inteligência artificial, automações, planos, preços, "
    "quanto custa, como funciona, agendar demonstração."
)

# Alucinações clássicas do Whisper em trechos de ruído de linha/silêncio
HALLUCINATION_PHRASES = (
    "obrigado por assistir",
    "legendas pela comunidade",
    "legendado por",
    "inscreva-se no canal",
    "amara.org",
    "subtitles by",
)

class BatchTask:
    def __init__(self, priority: int, audio_np: np.ndarray, initial_prompt: str, future: asyncio.Future):
        self.priority = priority # 0=AMD, 1=STT Live, 2=Batch
        self.audio_np = audio_np
        if initial_prompt:
            self.initial_prompt = initial_prompt
        elif priority == 0:
            self.initial_prompt = AMD_INITIAL_PROMPT_PT
        else:
            self.initial_prompt = CONVERSATIONAL_PROMPT_PT
        self.future = future
        self.created_at = time.time()

class PriorityInferenceWorker:
    def __init__(self):
        self.backend = os.getenv("WHISPER_BACKEND", "faster-whisper").strip().lower()
        self.model_size = os.getenv("WHISPER_MODEL_SIZE", "small")
        self.device = os.getenv("WHISPER_DEVICE", "auto")
        self.compute_type = os.getenv("WHISPER_COMPUTE_TYPE", "auto")
        self.num_workers = int(os.getenv("WHISPER_NUM_WORKERS", "4"))
        self.max_batch_size = int(os.getenv("WHISPER_MAX_BATCH_SIZE", "8"))
        self.micro_batch_window_sec = float(os.getenv("WHISPER_BATCH_WINDOW_SEC", "0.040"))

        self.queue: List[BatchTask] = []
        self.lock = asyncio.Lock()
        self._mlx_lock = threading.Lock()
        self.running = False
        self.model = None
        self.mlx_whisper = None
        max_exec_workers = 1 if self.backend == "mlx" else self.num_workers
        self.executor = ThreadPoolExecutor(max_workers=max_exec_workers)

    def load_model(self):
        if self.backend == "mlx":
            import mlx_whisper
            self.mlx_whisper = mlx_whisper
            print(
                f"[PriorityWorker] Carregando modelo MLX Whisper '{self.model_size}' "
                f"(Backend: mlx/Metal, Workers: 1)..."
            )
            dummy = np.zeros(16000, dtype=np.float32)
            try:
                with self._mlx_lock:
                    self.mlx_whisper.transcribe(
                        dummy,
                        path_or_hf_repo=self.model_size,
                        language="pt",
                    )
                print("[PriorityWorker] ✅ Warmup MLX Metal concluído com sucesso!")
            except Exception as e:
                print(f"[PriorityWorker] Warmup MLX avisou: {e}")
            return

        from faster_whisper import WhisperModel
        print(
            f"[PriorityWorker] Carregando modelo Whisper '{self.model_size}' "
            f"(Device: {self.device}, Compute: {self.compute_type}, Workers C++: {self.num_workers})..."
        )
        self.model = WhisperModel(
            self.model_size,
            device=self.device,
            compute_type=self.compute_type,
            num_workers=self.num_workers
        )
        dummy = np.zeros(16000, dtype=np.float32)
        try:
            segments, _ = self.model.transcribe(dummy, language="pt", beam_size=1)
            list(segments)
            print("[PriorityWorker] ✅ Warmup concluído com sucesso!")
        except Exception as e:
            print(f"[PriorityWorker] Warmup avisou: {e}")

    async def start(self):
        self.running = True
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(self.executor, self.load_model)
        asyncio.create_task(self._worker_loop())

    async def submit_task(self, audio_np: np.ndarray, priority: int = 1, initial_prompt: str = None) -> str:
        loop = asyncio.get_running_loop()
        future = loop.create_future()
        task = BatchTask(priority, audio_np, initial_prompt, future)

        async with self.lock:
            inserted = False
            for i, t in enumerate(self.queue):
                if task.priority < t.priority:
                    self.queue.insert(i, task)
                    inserted = True
                    break
            if not inserted:
                self.queue.append(task)

        return await future

    async def _worker_loop(self):
        loop = asyncio.get_running_loop()

        while self.running:
            if not self.queue:
                await asyncio.sleep(0.005)
                continue

            # Se houver tarefa de AMD prioritária (P0) pronta, usa micro-janela ultrarrápida (10ms)
            has_p0 = any(t.priority == 0 for t in self.queue)
            batch_wait = 0.010 if has_p0 else self.micro_batch_window_sec
            await asyncio.sleep(batch_wait)

            async with self.lock:
                batch_tasks = self.queue[:self.max_batch_size]
                self.queue = self.queue[self.max_batch_size:]

            if not batch_tasks:
                continue

            # Executa todas as tasks do micro-batch simultaneamente nos workers C++/CUDA do CTranslate2 (que libera o GIL)
            try:
                results = await asyncio.gather(
                    *[loop.run_in_executor(self.executor, self._transcribe_single, task) for task in batch_tasks],
                    return_exceptions=True
                )
                for task, result in zip(batch_tasks, results):
                    if not task.future.done():
                        if isinstance(result, Exception):
                            task.future.set_result("")
                        else:
                            task.future.set_result(result)
            except Exception as e:
                for task in batch_tasks:
                    if not task.future.done():
                        task.future.set_exception(e)

    def _transcribe_single(self, task: BatchTask) -> str:
        if task.audio_np is None or len(task.audio_np) < 800:
            return ""
        try:
            if self.backend == "mlx":
                rms = float(np.sqrt(np.mean(task.audio_np ** 2)))
                if rms < 0.004:
                    return ""
                with self._mlx_lock:
                    res = self.mlx_whisper.transcribe(
                        task.audio_np,
                        path_or_hf_repo=self.model_size,
                        language="pt",
                        temperature=0.0,
                        condition_on_previous_text=False,
                        compression_ratio_threshold=1.8,
                        no_speech_threshold=0.6,
                        initial_prompt=task.initial_prompt,
                    )
                text = str((res or {}).get("text", "")).strip()
            else:
                segments, _ = self.model.transcribe(
                    task.audio_np,
                    language="pt",
                    beam_size=1,
                    best_of=1,
                    temperature=0.0,
                    condition_on_previous_text=False,
                    without_timestamps=True,
                    vad_filter=True,
                    vad_parameters=dict(
                        min_silence_duration_ms=250,
                        speech_pad_ms=150
                    ),
                    compression_ratio_threshold=1.8,
                    no_speech_threshold=0.6,
                    repetition_penalty=1.2,
                    initial_prompt=task.initial_prompt
                )
                text = " ".join([s.text for s in segments]).strip()

            lower_text = text.lower()
            for hall in HALLUCINATION_PHRASES:
                if hall in lower_text:
                    return ""
            tokens = [
                w.strip(".,!?;:\"'()[]")
                for w in lower_text.split()
                if w.strip(".,!?;:\"'()[]")
            ]
            if len(tokens) >= 6 and (len(set(tokens)) / len(tokens)) < 0.35:
                return ""
            return text
        except Exception as err:
            print(f"[PriorityWorker] Erro na transcrição de task: {err}")
            return ""

    def stop(self):
        self.running = False
        self.executor.shutdown(wait=False)
