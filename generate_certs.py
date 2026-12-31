"""Generate a local SAN TLS certificate for HTTPS/WSS LAN serving (getUserMedia secure context)."""

from __future__ import annotations

import ipaddress
import socket
from datetime import datetime, timedelta, timezone
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID


def _collect_local_ips() -> list[ipaddress.IPv4Address]:
    ips: set[ipaddress.IPv4Address] = {
        ipaddress.IPv4Address("192.168.137.1"),
        ipaddress.IPv4Address("172.18.177.164"),
    }
    try:
        for raw in socket.gethostbyname_ex(socket.gethostname())[2]:
            try:
                addr = ipaddress.IPv4Address(raw)
                if not addr.is_loopback:
                    ips.add(addr)
            except ValueError:
                pass
    except OSError:
        pass
    return sorted(ips, key=lambda x: str(x))


def generate_lan_certs() -> tuple[Path, Path]:
    root = Path(__file__).resolve().parent
    certs_dir = root / "certs"
    certs_dir.mkdir(parents=True, exist_ok=True)
    cert_path = certs_dir / "lan-cert.pem"
    key_path = certs_dir / "lan-key.pem"

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    lan_ips = _collect_local_ips()

    subject = issuer = x509.Name(
        [
            x509.NameAttribute(NameOID.COUNTRY_NAME, "IN"),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "ai_anpr_system"),
            x509.NameAttribute(NameOID.COMMON_NAME, str(lan_ips[0])),
        ]
    )

    san_entries: list[x509.GeneralName] = [x509.IPAddress(ip) for ip in lan_ips]
    san_entries.append(x509.DNSName(socket.gethostname()))

    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=825))
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )

    key_path.write_bytes(
        key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.TraditionalOpenSSL,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    print(f"Generated TLS cert: {cert_path} for IPs={[str(i) for i in lan_ips]}")
    return cert_path, key_path


if __name__ == "__main__":
    generate_lan_certs()
