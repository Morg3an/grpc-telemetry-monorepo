#!/usr/bin/env python3
"""
Python gRPC Telemetry Data Processing Service.
Computes statistical aggregates (min, max, mean, median, std dev, variance, percentiles)
over binary Protocol Buffer telemetry payloads.
"""

import math
import os
import sys
import time
import signal
import logging
from concurrent import futures
from pathlib import Path
import numpy as np
import grpc

# Add generated directory to path for clean import resolution
current_dir = Path(__file__).resolve().parent
generated_dir = current_dir / "generated"
if str(generated_dir) not in sys.path:
    sys.path.insert(0, str(generated_dir))

try:
    import telemetry_pb2
    import telemetry_pb2_grpc
except ImportError:
    from generated import telemetry_pb2
    from generated import telemetry_pb2_grpc

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [data-service] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("data-service")

# DetectAnomaly parameters
DEFAULT_Z_THRESHOLD = 3.5  # Iglewicz & Hoaglin's recommended cut-off for modified z-scores
MIN_HISTORY_POINTS = 7  # fewer past days than this gives no meaningful baseline
MAX_HISTORY_POINTS = 10_000
MAD_SCALE = 0.6745  # makes MAD comparable to a standard deviation for normal data
MEAN_AD_SCALE = 1.253314  # sqrt(pi/2), used when MAD is zero


def _percentiles(arr):
    if arr.size == 0:
        return telemetry_pb2.Percentiles()
    p = np.percentile(arr, [25, 50, 75, 90, 95, 99])
    return telemetry_pb2.Percentiles(
        p25=float(p[0]), p50=float(p[1]), p75=float(p[2]),
        p90=float(p[3]), p95=float(p[4]), p99=float(p[5]),
    )


def robust_z_score(history, today):
    """Return (median, mad, z) for ``today`` against ``history``.

    Uses the modified z-score 0.6745 * (x - median) / MAD. When MAD is zero
    (more than half the days identical) it falls back to the mean absolute
    deviation, (x - median) / (1.253314 * MeanAD), as Iglewicz and Hoaglin
    suggest. If the history has no spread at all, any difference from it is
    reported as +/-inf.
    """
    median = float(np.median(history))
    deviations = np.abs(history - median)
    mad = float(np.median(deviations))
    diff = today - median

    if mad > 0:
        z = MAD_SCALE * diff / mad
    else:
        mean_ad = float(np.mean(deviations))
        if mean_ad > 0:
            z = diff / (MEAN_AD_SCALE * mean_ad)
        elif diff == 0:
            z = 0.0
        else:
            z = math.copysign(math.inf, diff)
    return median, mad, float(z)


class TelemetryServiceServicer(telemetry_pb2_grpc.TelemetryServiceServicer):
    """Implementation of TelemetryService gRPC endpoints."""

    def __init__(self):
        self.service_start_time = time.time()
        self.total_requests_processed = 0
        self.total_points_processed = 0

    def CalculateMetrics(self, request, context):
        start_time = time.perf_counter()
        metric_id = request.metric_id or "unspecified_metric"
        data_points = request.data_points
        count = len(data_points)

        logger.info(
            f"Received RPC CalculateMetrics -> metric_id: '{metric_id}', "
            f"data_points: {count}, metadata: {dict(request.metadata)}"
        )

        if count == 0:
            processing_time_ms = (time.perf_counter() - start_time) * 1000.0
            return telemetry_pb2.MetricsResponse(
                metric_id=metric_id,
                count=0,
                sum=0.0,
                min=0.0,
                max=0.0,
                mean=0.0,
                median=0.0,
                standard_deviation=0.0,
                variance=0.0,
                percentiles=telemetry_pb2.Percentiles(
                    p25=0.0, p50=0.0, p75=0.0, p90=0.0, p95=0.0, p99=0.0
                ),
                processing_time_ms=processing_time_ms,
                timestamp=int(time.time() * 1000),
                metadata=dict(request.metadata),
            )

        # High-performance NumPy statistical computations
        arr = np.array(data_points, dtype=np.float64)

        sum_val = float(np.sum(arr))
        min_val = float(np.min(arr))
        max_val = float(np.max(arr))
        mean_val = float(np.mean(arr))
        median_val = float(np.median(arr))
        std_val = float(np.std(arr))
        var_val = float(np.var(arr))

        # Percentile calculations
        p25 = float(np.percentile(arr, 25))
        p50 = float(np.percentile(arr, 50))
        p75 = float(np.percentile(arr, 75))
        p90 = float(np.percentile(arr, 90))
        p95 = float(np.percentile(arr, 95))
        p99 = float(np.percentile(arr, 99))

        processing_time_ms = (time.perf_counter() - start_time) * 1000.0

        self.total_requests_processed += 1
        self.total_points_processed += count

        logger.info(
            f"Computed metrics for '{metric_id}' in {processing_time_ms:.3f}ms: "
            f"count={count}, mean={mean_val:.4f}, min={min_val:.4f}, max={max_val:.4f}, std={std_val:.4f}"
        )

        response = telemetry_pb2.MetricsResponse(
            metric_id=metric_id,
            count=count,
            sum=sum_val,
            min=min_val,
            max=max_val,
            mean=mean_val,
            median=median_val,
            standard_deviation=std_val,
            variance=var_val,
            percentiles=telemetry_pb2.Percentiles(
                p25=p25, p50=p50, p75=p75, p90=p90, p95=p95, p99=p99
            ),
            processing_time_ms=processing_time_ms,
            timestamp=int(time.time() * 1000),
            metadata=dict(request.metadata),
        )
        return response

    def DetectAnomaly(self, request, context):
        """Flag today's value if it is a robust upward outlier versus history.

        Order of checks: invalid input (INVALID_ARGUMENT), low coverage today,
        too little history, then the robust z-score. Only increases are
        flagged ("spike"): for anomaly rates a drop is not a censorship signal.
        """
        history = np.asarray(request.history, dtype=np.float64)
        today = float(request.today)

        if history.size > MAX_HISTORY_POINTS:
            context.abort(
                grpc.StatusCode.INVALID_ARGUMENT,
                f"history must have at most {MAX_HISTORY_POINTS} values",
            )
        if not (np.all(np.isfinite(history)) and math.isfinite(today)):
            context.abort(grpc.StatusCode.INVALID_ARGUMENT, "history and today must be finite")

        threshold = request.z_threshold if request.z_threshold > 0 else DEFAULT_Z_THRESHOLD
        result = telemetry_pb2.SeriesAnalysis(
            series_id=request.series_id,
            history_percentiles=_percentiles(history),
        )

        if history.size > 0:
            median, mad, z = robust_z_score(history, today)
            result.baseline_median = median
            result.mad = mad

        if request.today_measurements < request.min_measurements:
            result.reason = "low_coverage"
        elif history.size < MIN_HISTORY_POINTS:
            result.reason = "insufficient_history"
        else:
            result.robust_z = z
            result.flagged = z >= threshold
            result.reason = "spike" if result.flagged else "normal"

        return result

    def CheckHealth(self, request, context):
        uptime = int(time.time() - self.service_start_time)
        logger.info(
            f"Health check probe received from '{request.client_name}'. "
            f"Uptime: {uptime}s, Requests: {self.total_requests_processed}"
        )
        return telemetry_pb2.HealthResponse(
            status=telemetry_pb2.HealthResponse.Status.HEALTHY,
            service_name="python-telemetry-cruncher",
            version="1.1.0",
            uptime_seconds=uptime,
        )


REPO_ROOT = current_dir.parent
DEFAULT_CERT_DIR = REPO_ROOT / "certs"


def _resolve(path_value, default_name):
    """Resolve a cert path from env; relative paths are taken from the repo root."""
    path = Path(path_value) if path_value else DEFAULT_CERT_DIR / default_name
    return path if path.is_absolute() else REPO_ROOT / path


def load_server_credentials(env=None):
    """Build mTLS server credentials from environment variables.

    Returns None only when GRPC_INSECURE is exactly "1", in which case a
    warning is logged and the caller should serve plaintext. Otherwise the CA,
    server certificate and key must all be readable, and clients must present
    a certificate signed by that CA.
    """
    env = os.environ if env is None else env

    if env.get("GRPC_INSECURE") == "1":
        logger.warning(
            "GRPC_INSECURE=1: serving gRPC in PLAINTEXT without client authentication. "
            "Use only for local debugging."
        )
        return None

    paths = {
        "GRPC_CA_CERT": _resolve(env.get("GRPC_CA_CERT"), "ca.pem"),
        "GRPC_SERVER_CERT": _resolve(env.get("GRPC_SERVER_CERT"), "server.pem"),
        "GRPC_SERVER_KEY": _resolve(env.get("GRPC_SERVER_KEY"), "server.key"),
    }
    missing = [f"{name}={path}" for name, path in paths.items() if not path.is_file()]
    if missing:
        raise RuntimeError(
            "mTLS certificate files not found: "
            + ", ".join(missing)
            + ". Run scripts/gen-dev-certs.sh or set GRPC_INSECURE=1 to allow plaintext."
        )

    return grpc.ssl_server_credentials(
        [(paths["GRPC_SERVER_KEY"].read_bytes(), paths["GRPC_SERVER_CERT"].read_bytes())],
        root_certificates=paths["GRPC_CA_CERT"].read_bytes(),
        require_client_auth=True,
    )


def create_server(host="0.0.0.0", port=50051, max_workers=10, credentials=None, insecure=False):
    """Create the gRPC server.

    Pass ``credentials`` from load_server_credentials() for mTLS. Plaintext is
    only used when ``insecure=True`` is passed explicitly.
    """
    if credentials is None and not insecure:
        raise ValueError(
            "Refusing to start without TLS credentials; "
            "set GRPC_INSECURE=1 to allow plaintext explicitly."
        )

    server = grpc.server(
        futures.ThreadPoolExecutor(max_workers=max_workers),
        options=[
            ("grpc.max_receive_message_length", 50 * 1024 * 1024),
            ("grpc.max_send_message_length", 50 * 1024 * 1024),
        ],
    )
    servicer = TelemetryServiceServicer()
    telemetry_pb2_grpc.add_TelemetryServiceServicer_to_server(servicer, server)
    requested = f"{host}:{port}"
    if credentials is not None:
        bound_port = server.add_secure_port(requested, credentials)
    else:
        bound_port = server.add_insecure_port(requested)
    return server, f"{host}:{bound_port}"


def serve():
    host = os.getenv("GRPC_HOST", "0.0.0.0")
    port = int(os.getenv("GRPC_PORT", "50051"))
    credentials = load_server_credentials()
    server, bind_address = create_server(
        host=host, port=port, credentials=credentials, insecure=credentials is None
    )

    server.start()
    mode = "mTLS (client certificate required)" if credentials else "PLAINTEXT"
    logger.info(f"gRPC Python Data Service listening on {bind_address} [{mode}]")

    def graceful_shutdown(signum, frame):
        logger.info("Shutdown signal received. Stopping gRPC server gracefully...")
        server.stop(grace=3).wait()
        logger.info("gRPC server stopped.")
        sys.exit(0)

    signal.signal(signal.SIGINT, graceful_shutdown)
    signal.signal(signal.SIGTERM, graceful_shutdown)

    try:
        server.wait_for_termination()
    except KeyboardInterrupt:
        logger.info("Keyboard interrupt received.")
        server.stop(grace=1).wait()


if __name__ == "__main__":
    serve()
