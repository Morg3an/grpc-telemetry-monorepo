"""
Unit and integration tests for Python gRPC Data Service.
"""

import logging
import subprocess
import sys
import time
from pathlib import Path
import numpy as np
import pytest
import grpc

current_dir = Path(__file__).resolve().parent
generated_dir = current_dir / "generated"
if str(generated_dir) not in sys.path:
    sys.path.insert(0, str(generated_dir))

import telemetry_pb2
import telemetry_pb2_grpc
import math

from server import (
    DEFAULT_Z_THRESHOLD,
    MIN_HISTORY_POINTS,
    TelemetryServiceServicer,
    create_server,
    load_server_credentials,
)

REPO_ROOT = current_dir.parent
GEN_CERTS = REPO_ROOT / "scripts" / "gen-dev-certs.sh"


class MockContext:
    """Mock gRPC context for direct servicer testing."""
    def __init__(self):
        self.code = None
        self.details = None

    def set_code(self, code):
        self.code = code

    def set_details(self, details):
        self.details = details

    def abort(self, code, details):
        self.code = code
        self.details = details
        raise AbortCalled(code, details)


class AbortCalled(Exception):
    """Raised by MockContext.abort, mirroring grpc's ServicerContext.abort."""


def test_calculate_metrics_basic():
    servicer = TelemetryServiceServicer()
    data = [10.0, 20.0, 30.0, 40.0, 50.0]
    request = telemetry_pb2.MetricsRequest(
        metric_id="test_sensor",
        data_points=data,
        metadata={"unit": "celsius", "host": "edge-01"},
        timestamp=int(time.time() * 1000),
    )
    context = MockContext()
    response = servicer.CalculateMetrics(request, context)

    assert response.metric_id == "test_sensor"
    assert response.count == 5
    assert response.sum == pytest.approx(150.0)
    assert response.min == pytest.approx(10.0)
    assert response.max == pytest.approx(50.0)
    assert response.mean == pytest.approx(30.0)
    assert response.median == pytest.approx(30.0)
    assert response.standard_deviation == pytest.approx(np.std(data))
    assert response.variance == pytest.approx(np.var(data))
    assert response.percentiles.p50 == pytest.approx(30.0)
    assert response.metadata["unit"] == "celsius"
    assert response.metadata["host"] == "edge-01"
    assert response.processing_time_ms > 0


def test_calculate_metrics_empty():
    servicer = TelemetryServiceServicer()
    request = telemetry_pb2.MetricsRequest(
        metric_id="empty_metric",
        data_points=[],
    )
    context = MockContext()
    response = servicer.CalculateMetrics(request, context)

    assert response.metric_id == "empty_metric"
    assert response.count == 0
    assert response.sum == 0.0
    assert response.min == 0.0
    assert response.max == 0.0
    assert response.mean == 0.0
    assert response.median == 0.0
    assert response.standard_deviation == 0.0
    assert response.variance == 0.0


def test_calculate_metrics_single_point():
    servicer = TelemetryServiceServicer()
    request = telemetry_pb2.MetricsRequest(
        metric_id="single_point",
        data_points=[42.0],
    )
    context = MockContext()
    response = servicer.CalculateMetrics(request, context)

    assert response.count == 1
    assert response.sum == 42.0
    assert response.min == 42.0
    assert response.max == 42.0
    assert response.mean == 42.0
    assert response.median == 42.0
    assert response.standard_deviation == 0.0
    assert response.variance == 0.0


def test_calculate_metrics_large_dataset():
    servicer = TelemetryServiceServicer()
    np.random.seed(42)
    large_data = np.random.normal(loc=100.0, scale=15.0, size=50000).tolist()

    request = telemetry_pb2.MetricsRequest(
        metric_id="large_scale_telemetry",
        data_points=large_data,
    )
    context = MockContext()
    response = servicer.CalculateMetrics(request, context)

    assert response.count == 50000
    assert response.mean == pytest.approx(100.0, abs=0.5)
    assert response.standard_deviation == pytest.approx(15.0, abs=0.5)
    assert response.processing_time_ms < 100.0  # NumPy should compute 50k points in < 100ms


def test_check_health():
    servicer = TelemetryServiceServicer()
    request = telemetry_pb2.HealthRequest(client_name="test_runner")
    context = MockContext()
    response = servicer.CheckHealth(request, context)

    assert response.status == telemetry_pb2.HealthResponse.Status.HEALTHY
    assert response.service_name == "python-telemetry-cruncher"
    assert response.version == "1.1.0"
    assert response.uptime_seconds >= 0


def test_grpc_end_to_end_socket():
    """Verify live gRPC client communicating with gRPC server over TCP socket."""
    test_port = 50059
    server, bind_address = create_server(host="127.0.0.1", port=test_port, insecure=True)
    server.start()

    try:
        with grpc.insecure_channel(f"127.0.0.1:{test_port}") as channel:
            stub = telemetry_pb2_grpc.TelemetryServiceStub(channel)

            # Test Health RPC
            health_res = stub.CheckHealth(telemetry_pb2.HealthRequest(client_name="socket_test"))
            assert health_res.status == telemetry_pb2.HealthResponse.Status.HEALTHY

            # Test Metrics RPC
            data = [2.5, 3.5, 4.0, 5.0, 10.0]
            req = telemetry_pb2.MetricsRequest(
                metric_id="socket_metric",
                data_points=data,
                metadata={"test": "true"}
            )
            metrics_res = stub.CalculateMetrics(req)

            assert metrics_res.count == 5
            assert metrics_res.sum == pytest.approx(25.0)
            assert metrics_res.min == pytest.approx(2.5)
            assert metrics_res.max == pytest.approx(10.0)
            assert metrics_res.mean == pytest.approx(5.0)
    finally:
        server.stop(grace=0)


# --- Mutual TLS -------------------------------------------------------------


def _gen_certs(out_dir):
    subprocess.run([str(GEN_CERTS), str(out_dir)], check=True, capture_output=True)
    return out_dir


@pytest.fixture(scope="module")
def certs(tmp_path_factory):
    return _gen_certs(tmp_path_factory.mktemp("certs"))


@pytest.fixture(scope="module")
def rogue_certs(tmp_path_factory):
    """A second, unrelated CA and client cert that the server must not trust."""
    return _gen_certs(tmp_path_factory.mktemp("rogue-certs"))


def _tls_env(certs_dir):
    return {
        "GRPC_CA_CERT": str(certs_dir / "ca.pem"),
        "GRPC_SERVER_CERT": str(certs_dir / "server.pem"),
        "GRPC_SERVER_KEY": str(certs_dir / "server.key"),
    }


@pytest.fixture
def mtls_server(certs):
    credentials = load_server_credentials(_tls_env(certs))
    server, bind_address = create_server(host="127.0.0.1", port=0, credentials=credentials)
    server.start()
    try:
        yield bind_address
    finally:
        server.stop(grace=0)


def _secure_stub(target, ca, key=None, chain=None):
    creds = grpc.ssl_channel_credentials(
        root_certificates=ca.read_bytes(),
        private_key=key.read_bytes() if key else None,
        certificate_chain=chain.read_bytes() if chain else None,
    )
    channel = grpc.secure_channel(target, creds)
    return channel, telemetry_pb2_grpc.TelemetryServiceStub(channel)


def test_load_server_credentials_requires_certs_without_insecure_flag(tmp_path):
    env = _tls_env(tmp_path)  # files do not exist
    with pytest.raises(RuntimeError, match="gen-dev-certs.sh"):
        load_server_credentials(env)


def test_load_server_credentials_insecure_flag_warns(caplog):
    with caplog.at_level(logging.WARNING, logger="data-service"):
        assert load_server_credentials({"GRPC_INSECURE": "1"}) is None
    assert any("PLAINTEXT" in r.message for r in caplog.records)


def test_load_server_credentials_ignores_non_exact_insecure_values(tmp_path):
    env = {**_tls_env(tmp_path), "GRPC_INSECURE": "true"}
    with pytest.raises(RuntimeError):
        load_server_credentials(env)


def test_create_server_refuses_plaintext_by_default():
    with pytest.raises(ValueError, match="GRPC_INSECURE"):
        create_server(host="127.0.0.1", port=0)


def test_mtls_client_with_valid_cert_succeeds(certs, mtls_server):
    channel, stub = _secure_stub(
        mtls_server, certs / "ca.pem", certs / "client.key", certs / "client.pem"
    )
    with channel:
        res = stub.CalculateMetrics(
            telemetry_pb2.MetricsRequest(metric_id="mtls", data_points=[1.0, 2.0, 3.0]),
            timeout=5,
        )
    assert res.count == 3
    assert res.mean == pytest.approx(2.0)


def test_mtls_client_without_cert_is_rejected(certs, mtls_server):
    channel, stub = _secure_stub(mtls_server, certs / "ca.pem")
    with channel, pytest.raises(grpc.RpcError) as exc:
        stub.CheckHealth(telemetry_pb2.HealthRequest(client_name="no-cert"), timeout=5)
    assert exc.value.code() == grpc.StatusCode.UNAVAILABLE


def test_mtls_client_cert_from_untrusted_ca_is_rejected(certs, rogue_certs, mtls_server):
    channel, stub = _secure_stub(
        mtls_server, certs / "ca.pem", rogue_certs / "client.key", rogue_certs / "client.pem"
    )
    with channel, pytest.raises(grpc.RpcError) as exc:
        stub.CheckHealth(telemetry_pb2.HealthRequest(client_name="rogue"), timeout=5)
    assert exc.value.code() == grpc.StatusCode.UNAVAILABLE


def test_plaintext_client_cannot_talk_to_mtls_server(mtls_server):
    with grpc.insecure_channel(mtls_server) as channel:
        stub = telemetry_pb2_grpc.TelemetryServiceStub(channel)
        with pytest.raises(grpc.RpcError):
            stub.CheckHealth(telemetry_pb2.HealthRequest(client_name="plain"), timeout=5)


# --- DetectAnomaly ----------------------------------------------------------

NOISY_HISTORY = [0.05, 0.06, 0.04, 0.05, 0.07, 0.05, 0.06, 0.04, 0.05, 0.06, 0.05, 0.04, 0.06, 0.05]


def detect(history, today, today_measurements=100, min_measurements=20, z_threshold=0.0):
    request = telemetry_pb2.SeriesRequest(
        series_id="AS1/web_connectivity/2026-12-01",
        history=history,
        today=today,
        today_measurements=today_measurements,
        min_measurements=min_measurements,
        z_threshold=z_threshold,
    )
    return TelemetryServiceServicer().DetectAnomaly(request, MockContext())


def test_detect_flat_series_is_normal():
    res = detect([0.1] * 14, 0.1)
    assert res.series_id == "AS1/web_connectivity/2026-12-01"
    assert res.reason == "normal"
    assert not res.flagged
    assert res.baseline_median == pytest.approx(0.1)
    assert res.mad == 0.0
    assert res.robust_z == 0.0


def test_detect_value_within_normal_spread_is_not_flagged():
    res = detect(NOISY_HISTORY, 0.06)
    assert res.reason == "normal"
    assert not res.flagged
    assert res.baseline_median == pytest.approx(0.05)
    assert res.mad == pytest.approx(0.01)
    assert res.robust_z == pytest.approx(0.6745 * (0.06 - 0.05) / 0.01)


def test_detect_clear_spike_is_flagged():
    res = detect(NOISY_HISTORY, 0.40)
    assert res.reason == "spike"
    assert res.flagged
    assert res.robust_z > DEFAULT_Z_THRESHOLD
    assert res.robust_z == pytest.approx(0.6745 * (0.40 - 0.05) / 0.01)


def test_detect_drop_is_not_a_spike():
    res = detect(NOISY_HISTORY, 0.0)
    assert res.robust_z < 0
    assert res.reason == "normal"
    assert not res.flagged


def test_detect_respects_custom_threshold():
    # z = 0.6745 * 0.03 / 0.01 = 2.02: below the default, above a threshold of 2
    assert not detect(NOISY_HISTORY, 0.08).flagged
    res = detect(NOISY_HISTORY, 0.08, z_threshold=2.0)
    assert res.flagged
    assert res.reason == "spike"


def test_detect_too_few_measurements_is_low_coverage():
    res = detect(NOISY_HISTORY, 0.90, today_measurements=5, min_measurements=20)
    assert res.reason == "low_coverage"
    assert not res.flagged
    # Baseline statistics are still reported for context
    assert res.baseline_median == pytest.approx(0.05)


def test_detect_low_coverage_takes_precedence_over_short_history():
    res = detect([], 0.9, today_measurements=1, min_measurements=20)
    assert res.reason == "low_coverage"


def test_detect_empty_history_is_insufficient():
    res = detect([], 0.5)
    assert res.reason == "insufficient_history"
    assert not res.flagged
    assert res.baseline_median == 0.0
    assert res.mad == 0.0
    assert res.robust_z == 0.0
    assert res.history_percentiles.p50 == 0.0


def test_detect_short_history_is_insufficient():
    res = detect([0.05] * (MIN_HISTORY_POINTS - 1), 0.9)
    assert res.reason == "insufficient_history"
    assert not res.flagged


def test_detect_mad_zero_falls_back_to_mean_absolute_deviation():
    # Most days identical, one outlier: MAD is 0 but the history has spread.
    history = [0.05] * 13 + [0.19]
    res = detect(history, 0.40)
    assert res.mad == 0.0
    mean_ad = sum(abs(x - 0.05) for x in history) / len(history)  # 0.01
    assert res.robust_z == pytest.approx((0.40 - 0.05) / (1.253314 * mean_ad))
    assert math.isfinite(res.robust_z)
    assert res.flagged
    assert res.reason == "spike"


def test_detect_mad_zero_without_any_spread_flags_any_increase():
    res = detect([0.0] * 14, 0.25)
    assert res.mad == 0.0
    assert res.robust_z == math.inf
    assert res.flagged
    assert res.reason == "spike"


def test_detect_reports_history_percentiles():
    res = detect([float(i) for i in range(1, 101)], 50.0, min_measurements=0)
    assert res.history_percentiles.p50 == pytest.approx(50.5)
    assert res.history_percentiles.p99 == pytest.approx(np.percentile(range(1, 101), 99))


@pytest.mark.parametrize("history,today", [([0.1] * 10 + [math.nan], 0.1), ([0.1] * 10, math.inf)])
def test_detect_rejects_non_finite_input(history, today):
    context = MockContext()
    request = telemetry_pb2.SeriesRequest(series_id="x", history=history, today=today)
    with pytest.raises(AbortCalled):
        TelemetryServiceServicer().DetectAnomaly(request, context)
    assert context.code == grpc.StatusCode.INVALID_ARGUMENT


def test_detect_anomaly_over_mtls(certs, mtls_server):
    channel, stub = _secure_stub(
        mtls_server, certs / "ca.pem", certs / "client.key", certs / "client.pem"
    )
    with channel:
        res = stub.DetectAnomaly(
            telemetry_pb2.SeriesRequest(
                series_id="AS33771/web_connectivity/2026-12-01",
                history=NOISY_HISTORY,
                today=0.4,
                today_measurements=500,
                min_measurements=20,
            ),
            timeout=5,
        )
    assert res.flagged
    assert res.reason == "spike"
