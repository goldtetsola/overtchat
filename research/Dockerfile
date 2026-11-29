FROM python:3.12-slim-bookworm
WORKDIR /research
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
 && useradd --system --uid 1001 --create-home researcher \
 && mkdir /data && chown researcher /data
COPY server.py engine.py evidence.py ./
USER researcher
EXPOSE 8090
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8090"]
