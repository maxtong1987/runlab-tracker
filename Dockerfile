FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOST=0.0.0.0 \
    PORT=8765 \
    TZ=Asia/Taipei \
    RUNLAB_DATA_DIR=/app/data \
    RUNLAB_SKILL_DIR=/skill

WORKDIR /app

# Application code (zero third-party Python dependencies; stdlib only)
COPY server.py google_health.py ./
COPY backend/ ./backend/
COPY static/ ./static/
COPY vendor/ ./vendor/

RUN mkdir -p /app/data/tcx

EXPOSE 8765

VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD python3 -c "import os, urllib.request; p = os.environ.get('PORT', '8765'); o = urllib.request.build_opener(urllib.request.ProxyHandler({})); r = o.open(f'http://127.0.0.1:{p}/api/health', timeout=3); assert r.status == 200" || exit 1

CMD ["python3", "server.py"]
