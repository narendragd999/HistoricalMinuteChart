FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=7860

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# HF Spaces runs containers as non-root user 1000
RUN useradd -m -u 1000 user
WORKDIR /app

COPY --chown=user:user screener/requirements.txt /app/screener/requirements.txt
RUN pip install --no-cache-dir duckdb yfinance -r /app/screener/requirements.txt

COPY --chown=user:user . /app
RUN mkdir -p /app/data /app/screener/data/cache_intraday \
    && chown -R user:user /app \
    && chmod +x /app/hf_entrypoint.sh

USER user
EXPOSE 7860

CMD ["/app/hf_entrypoint.sh"]
