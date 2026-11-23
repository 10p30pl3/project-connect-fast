FROM python:3.11-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends curl libsndfile1 espeak-ng \
  && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY main.py .

ENV TTS_MODELS_DIR=/app/models \
    TTS_DEFAULT_ENGINE=kokoro \
    TTS_DEFAULT_VOICE=pf_dora \
    PORT=8880

EXPOSE 8880

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8880"]
