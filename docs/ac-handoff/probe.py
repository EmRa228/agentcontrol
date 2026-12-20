"""Read-only HTTP smoke in a NEW temporary home. Pass an already verified official binary.
Never point this at a running panel. Linux, Python 3.11+. No credentials or bodies printed.
"""
import base64, json, os, pathlib, re, secrets, signal, socket, subprocess, sys, tempfile, time
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler
from urllib.error import HTTPError, URLError

class Local(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None

binary = pathlib.Path(sys.argv[1]).resolve(strict=True)
with tempfile.TemporaryDirectory() as home:
    project = pathlib.Path(home) / "ac-probe-project"
    project.mkdir()
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    password = secrets.token_urlsafe(36)
    auth = "Basic " + base64.b64encode(("opencode:" + password).encode()).decode()
    env = dict(HOME=home, PATH="/usr/bin:/bin", OPENCODE_PASSWORD=password,
               XDG_CONFIG_HOME=home+"/config", XDG_DATA_HOME=home+"/data",
               XDG_CACHE_HOME=home+"/cache", XDG_STATE_HOME=home+"/state", TMPDIR=home)
    proc = subprocess.Popen([binary, "serve", "--hostname", "127.0.0.1", "--port", str(port)],
                            env=env, cwd=home, start_new_session=True,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    base = f"http://127.0.0.1:{port}"
    opener = build_opener(ProxyHandler({}), Local())
    def get(path, signed=True):
        if proc.poll() is not None:
            raise RuntimeError("isolated service exited")
        try:
            res = opener.open(Request(base + path, headers={"Authorization": auth} if signed else {}), timeout=12)
        except HTTPError as error:
            res = error
        with res:
            return res.code, res.headers.get_content_type(), res.read(5_000_000)
    try:
        for _ in range(80):
            try:
                status, _, data = get("/api/info")
                if status == 200:
                    break
            except URLError:
                pass
            time.sleep(.15)
        else:
            raise RuntimeError("info not ready")
        print("runtime", json.loads(data).get("version"), "unauth info", get("/api/info",False)[0])
        for path in ["/openapi.json", "/", "/?directory=%2Ftmp", "/oc/"]:
            status, mime, body = get(path)
            print(path, status, mime, len(body))
            if path == "/openapi.json" and mime == "application/json":
                routes = json.loads(body).get("paths", {})
                print("API paths",len(routes), "session routes",len([x for x in routes if "session" in x]))
            if path == "/" and mime == "text/html":
                urls = re.findall(r'(?:src|href)="([^"]+)"', body.decode(errors="replace"))
                print("root-absolute", sum(u.startswith("/") for u in urls), "remote",sum("://" in u for u in urls))
                for u in urls:
                    if re.fullmatch(r"/[\w./-]+\.js",u):
                        code, typ, js = get(u)
                        print("first JS",code,typ,len(js))
                        break
        if os.environ.get("BROWSER_DEPS"):
            subprocess.run(["node",str(pathlib.Path(__file__).with_name("browser.cjs"))],
                input=json.dumps(dict(base=base,password=password,project=str(project))),text=True,
                check=True,timeout=65,env={**env,"BROWSER_DEPS":os.environ["BROWSER_DEPS"]})
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid,signal.SIGTERM)
            try:
                proc.wait(6)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid,signal.SIGKILL)
                proc.wait()
