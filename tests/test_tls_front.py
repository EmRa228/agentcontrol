import asyncio
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import tls_front  # noqa: E402


class RedirectTests(unittest.TestCase):
    def test_build_redirect_uses_host_and_public_port(self):
        response = tls_front.build_redirect(
            b"GET /oc/?x=1 HTTP/1.1\r\nHost: panel.example.com:30228\r\n\r\n",
            "panel.example.com:30228",
            30228,
        )
        self.assertIn(b"HTTP/1.1 308", response)
        self.assertIn(b"Location: https://panel.example.com:30228/oc/?x=1", response)

    def test_build_redirect_host_without_port(self):
        response = tls_front.build_redirect(
            b"GET /health HTTP/1.1\r\nHost: panel.example.com\r\n\r\n",
            "panel.example.com",
            30228,
        )
        self.assertIn(b"Location: https://panel.example.com:30228/health", response)

    def test_build_redirect_ipv6_host(self):
        self.assertEqual(tls_front.strip_port("[2001:db8::1]:30228"), "[2001:db8::1]")
        response = tls_front.build_redirect(
            b"GET / HTTP/1.1\r\nHost: [2001:db8::1]:30228\r\n\r\n",
            "[2001:db8::1]:30228",
            30228,
        )
        self.assertIn(b"Location: https://[2001:db8::1]:30228/", response)

    def test_absolute_form_target_is_reduced_to_path(self):
        response = tls_front.build_redirect(
            b"GET http://panel.example.com/health?x=1 HTTP/1.1\r\nHost: panel.example.com\r\n\r\n",
            "panel.example.com",
            30228,
        )
        self.assertIn(b"Location: https://panel.example.com:30228/health?x=1", response)


class HandleClientTests(unittest.TestCase):
    def test_tls_prefers_local_socket_and_falls_back_when_missing(self):
        async def echo(reader, writer):
            writer.write(await reader.readexactly(5))
            await writer.drain()
            writer.close()

        async def run(path):
            async with await asyncio.start_unix_server(echo, path) as local:
                await check(path, 0)
            async with await asyncio.start_server(echo, "127.0.0.1", 0) as tcp:
                await check(path + ".missing", tcp.sockets[0].getsockname()[1])

        async def check(path, port):
            async def front(reader, writer):
                await tls_front.handle_client(
                    reader, writer, upstream_host="127.0.0.1", upstream_port=port,
                    upstream_socket=path, public_port=30228, default_host="", timeout=2,
                )

            async with await asyncio.start_server(front, "127.0.0.1", 0) as server:
                reader, writer = await asyncio.open_connection("127.0.0.1", server.sockets[0].getsockname()[1])
                writer.write(b"\x16test")
                self.assertEqual(await asyncio.wait_for(reader.read(), 2), b"\x16test")
                writer.close()
                await writer.wait_closed()

        with tempfile.TemporaryDirectory() as tmp:
            asyncio.run(run(str(Path(tmp) / "front.sock")))

    def test_http_request_gets_redirect(self):
        async def run():
            server = await asyncio.start_server(
                lambda r, w: tls_front.handle_client(
                    r,
                    w,
                    upstream_host="127.0.0.1",
                    upstream_port=1,
                    public_port=30228,
                    default_host="panel.example.com",
                    timeout=2,
                ),
                "127.0.0.1",
                0,
            )
            port = server.sockets[0].getsockname()[1]
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.write(b"GET /health HTTP/1.1\r\nHost: panel.example.com\r\n\r\n")
            await writer.drain()
            data = await reader.read()
            writer.close()
            server.close()
            await server.wait_closed()
            return data

        data = asyncio.run(run())
        self.assertIn(b"308 Permanent Redirect", data)
        self.assertIn(b"https://panel.example.com:30228/health", data)

    def test_plain_ip_request_is_proxied_to_flask(self):
        async def upstream(reader, writer):
            data = await reader.read(4096)
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nip!")
            await writer.drain()
            writer.close()

        async def run():
            up = await asyncio.start_server(upstream, "127.0.0.1", 0)
            up_port = up.sockets[0].getsockname()[1]
            server = await asyncio.start_server(
                lambda r, w: tls_front.handle_client(
                    r,
                    w,
                    upstream_host="127.0.0.1",
                    upstream_port=1,
                    public_port=30228,
                    default_host="127.0.0.1",
                    timeout=2,
                    plain_port=up_port,
                ),
                "127.0.0.1",
                0,
            )
            port = server.sockets[0].getsockname()[1]
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.write(b"GET /health HTTP/1.1\r\nHost: 203.0.113.5:30228\r\n\r\n")
            await writer.drain()
            data = await reader.read()
            writer.close()
            server.close()
            up.close()
            await server.wait_closed()
            await up.wait_closed()
            return data

        self.assertIn(b"ip!", asyncio.run(run()))

    def test_plain_api_request_with_hostname_is_proxied_to_flask(self):
        async def upstream(reader, writer):
            data = await reader.read(4096)
            assert b"/api/health" in data
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\napi!")
            await writer.drain()
            writer.close()

        async def run():
            up = await asyncio.start_server(upstream, "127.0.0.1", 0)
            up_port = up.sockets[0].getsockname()[1]
            server = await asyncio.start_server(
                lambda r, w: tls_front.handle_client(
                    r,
                    w,
                    upstream_host="127.0.0.1",
                    upstream_port=1,
                    public_port=30228,
                    default_host="panel.example.com",
                    timeout=2,
                    plain_port=up_port,
                ),
                "127.0.0.1",
                0,
            )
            port = server.sockets[0].getsockname()[1]
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.write(b"GET /api/health HTTP/1.1\r\nHost: panel.example.com\r\n\r\n")
            await writer.drain()
            data = await reader.read()
            writer.close()
            server.close()
            up.close()
            await server.wait_closed()
            await up.wait_closed()
            return data

        self.assertIn(b"api!", asyncio.run(run()))

    def test_browser_pages_still_redirect_with_hostname(self):
        async def run():
            server = await asyncio.start_server(
                lambda r, w: tls_front.handle_client(
                    r,
                    w,
                    upstream_host="127.0.0.1",
                    upstream_port=1,
                    public_port=30228,
                    default_host="panel.example.com",
                    timeout=2,
                    plain_port=1,
                ),
                "127.0.0.1",
                0,
            )
            port = server.sockets[0].getsockname()[1]
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.write(b"GET / HTTP/1.1\r\nHost: panel.example.com\r\n\r\n")
            await writer.drain()
            data = await reader.read()
            writer.close()
            server.close()
            await server.wait_closed()
            return data

        data = asyncio.run(run())
        self.assertIn(b"308 Permanent Redirect", data)

    def test_tls_handshake_is_relayed_to_upstream(self):
        async def upstream(reader, writer):
            initial = await reader.read(10)
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
            await writer.drain()
            writer.write_eof()
            writer.close()

        async def run():
            up = await asyncio.start_server(upstream, "127.0.0.1", 0)
            up_port = up.sockets[0].getsockname()[1]
            server = await asyncio.start_server(
                lambda r, w: tls_front.handle_client(
                    r,
                    w,
                    upstream_host="127.0.0.1",
                    upstream_port=up_port,
                    public_port=30228,
                    default_host="",
                    timeout=2,
                ),
                "127.0.0.1",
                0,
            )
            port = server.sockets[0].getsockname()[1]
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.write(b"\x16\x03\x01fakehello")
            await writer.drain()
            data = await reader.read()
            writer.close()
            server.close()
            up.close()
            await server.wait_closed()
            await up.wait_closed()
            return data

        self.assertIn(b"ok", asyncio.run(run()))


if __name__ == "__main__":
    unittest.main()
