"""unnotator 010 のテスト用ワーカー（標準ライブラリだけ）。

Content-Length 区切りの JSON-RPC 2.0 を標準入出力で話す（契約: crates/worker/protocol/protocol.ts）。
動きは、カレントディレクトリ（拡張機能のフォルダ）の `echo-config.json` で変える。無ければ既定。

設定のキー:
  protocolVersion  initialize の応答の版（既定 1）
  initDelaySec     initialize に答えるまでの待ち（起動の期限の試験）
  methods          提供メソッドの一覧（既定は下の METHODS）
  eofWatch         true（既定）: 要求を別スレッドで処理し、メインスレッドが stdin の EOF を見て即終了する
                   （SDK の見張り相当）。false: 要求をメインスレッドで処理する（処理中は EOF を見ない）
  redirectStdout   true（既定）: sys.stdout を標準エラーへ付け替える（print() が通信を壊さない）
  crashAfterInit   true: initialize の応答のあと、すぐ異常終了する
  exitBeforeInit   true: initialize に答えず、すぐ終了する（起動中の終了）
  ignoreShutdown   true: shutdown と exit を無視する（強制終了の試験）
メソッド: echo / pid / hang / wait / progress / crash / big_blob / call_host / log / print / spawn_child
          raw_stdout / bad_frame / huge_frame / ignore_cancel_wait
"""
import json
import os
import subprocess
import sys
import threading
import time

try:
    with open("echo-config.json", encoding="utf-8") as f:
        CONFIG = json.load(f)
except FileNotFoundError:
    CONFIG = {}

METHODS = [
    "echo", "init_params", "settings_seen", "pid", "hang", "wait", "progress", "crash", "big_blob", "call_host",
    "log", "print", "spawn_child", "raw_stdout", "bad_frame", "huge_frame", "ignore_cancel_wait",
]

PROTO_OUT = sys.stdout.buffer
if CONFIG.get("redirectStdout", True):
    sys.stdout = sys.stderr
STDIN = sys.stdin.buffer
WRITE_LOCK = threading.Lock()
CANCELLED = set()
CANCEL_EVENT = threading.Condition()
BLOB_DIR = None
INIT_PARAMS = None
SETTINGS_SEEN = []
HOST_WAITERS = {}
HOST_COUNTER = [0]


def read_frame():
    length = None
    while True:
        line = STDIN.readline()
        if not line:
            return None
        line = line.strip()
        if not line:
            break
        key, _, value = line.decode("ascii", "replace").partition(":")
        if key.lower() == "content-length":
            length = int(value)
    if length is None:
        return None
    body = STDIN.read(length)
    if len(body) < length:
        return None
    return json.loads(body.decode("utf-8"))


def send(message):
    body = json.dumps(message, ensure_ascii=False).encode("utf-8")
    with WRITE_LOCK:
        PROTO_OUT.write(b"Content-Length: %d\r\n\r\n" % len(body) + body)
        PROTO_OUT.flush()


def respond(request_id, result=None, error=None):
    message = {"jsonrpc": "2.0", "id": request_id}
    if error is not None:
        message["error"] = error
    else:
        message["result"] = result
    send(message)


def notify(method, params):
    send({"jsonrpc": "2.0", "method": method, "params": params})


def is_cancelled(request_id):
    with CANCEL_EVENT:
        return request_id in CANCELLED


def wait_cancellable(request_id, seconds):
    """seconds 待つ。キャンセルされたら True を返す。"""
    deadline = time.monotonic() + seconds
    with CANCEL_EVENT:
        while request_id not in CANCELLED:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            CANCEL_EVENT.wait(remaining)
        return True


def call_host(method, params):
    HOST_COUNTER[0] += 1
    host_id = "h%d" % HOST_COUNTER[0]
    done = threading.Event()
    HOST_WAITERS[host_id] = [done, None]
    send({"jsonrpc": "2.0", "id": host_id, "method": method, "params": params})
    done.wait(30)
    return HOST_WAITERS.pop(host_id)[1]


def handle(request_id, method, params):
    params = params or {}
    if method == "echo":
        return respond(request_id, params)
    if method == "init_params":
        return respond(request_id, INIT_PARAMS)
    if method == "settings_seen":  # $/settingsChanged で受けた値の並び
        return respond(request_id, SETTINGS_SEEN)
    if method == "pid":
        return respond(request_id, {"pid": os.getpid(), "ppid": os.getppid()})
    if method == "hang":  # キャンセルを見ない
        time.sleep(float(params.get("sec", 10)))
        return respond(request_id, "done")
    if method == "ignore_cancel_wait":
        time.sleep(float(params.get("sec", 10)))
        return respond(request_id, "done")
    if method == "wait":  # 協調する: キャンセルで -32800 を返す
        if wait_cancellable(request_id, float(params.get("sec", 10))):
            return respond(request_id, error={"code": -32800, "message": "cancelled"})
        return respond(request_id, "done")
    if method == "progress":
        steps = int(params.get("steps", 4))
        delay = float(params.get("delaySec", 0.05))
        for i in range(1, steps + 1):
            if wait_cancellable(request_id, delay):
                return respond(request_id, error={"code": -32800, "message": "cancelled"})
            notify("$/progress", {"id": request_id, "fraction": i / steps, "message": "step %d" % i})
        return respond(request_id, {"steps": steps})
    if method == "crash":
        os._exit(int(params.get("code", 3)))
    if method == "big_blob":
        size = int(params.get("size", 2 * 1024 * 1024))
        name = params.get("name", "blob-%d.bin" % os.getpid())
        with open(os.path.join(BLOB_DIR, name), "wb") as f:
            f.write(b"\x07" * size)
        return respond(request_id, {"$blob": name, "dtype": "uint8", "shape": [size]})
    if method == "call_host":
        reply = call_host(params["method"], params.get("params", {}))
        return respond(request_id, reply)
    if method == "log":
        notify("$/log", {"level": params.get("level", "info"), "message": params.get("message", "")})
        return respond(request_id, None)
    if method == "print":  # sys.stdout の付け替えが効いていれば、標準エラーへ出る
        print(params.get("text", "hello from print"))
        return respond(request_id, None)
    if method == "spawn_child":
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
        return respond(request_id, {"childPid": child.pid})
    if method == "raw_stdout":  # 枠の外の文字を、本物の標準出力へ書く（通信を壊す）
        with WRITE_LOCK:
            PROTO_OUT.write(b"this is not a frame\n")
            PROTO_OUT.flush()
        return respond(request_id, None)
    if method == "bad_frame":
        with WRITE_LOCK:
            PROTO_OUT.write(b"Content-Length: 5\r\n\r\n{nope")
            PROTO_OUT.flush()
        return None
    if method == "huge_frame":
        with WRITE_LOCK:
            PROTO_OUT.write(b"Content-Length: 4294967295\r\n\r\n")
            PROTO_OUT.flush()
        return None
    return respond(request_id, error={"code": -32601, "message": "method not found: " + method})


def dispatch(message):
    method = message.get("method")
    request_id = message.get("id")
    if method is None:  # ホストへの要求への応答
        waiter = HOST_WAITERS.get(request_id)
        if waiter:
            waiter[1] = message.get("result") if "error" not in message else {"error": message["error"]}
            waiter[0].set()
        return
    if request_id is None:  # 通知
        if method == "$/cancelRequest":
            with CANCEL_EVENT:
                CANCELLED.add(message["params"]["id"])
                CANCEL_EVENT.notify_all()
        elif method == "$/settingsChanged":
            SETTINGS_SEEN.append(message["params"]["settings"])
        elif method == "exit":
            if not CONFIG.get("ignoreShutdown"):
                os._exit(0)
        return
    if method == "shutdown":
        if CONFIG.get("ignoreShutdown"):
            return None
        return respond(request_id, None)
    handle(request_id, method, message.get("params"))


def main():
    global BLOB_DIR, INIT_PARAMS
    threaded = CONFIG.get("eofWatch", True)
    while True:
        message = read_frame()
        if message is None:
            sys.stderr.write("stdin EOF, exiting\n")
            sys.stderr.flush()
            os._exit(0)
        if message.get("method") == "initialize":
            BLOB_DIR = message["params"]["blobDir"]
            INIT_PARAMS = message["params"]
            if CONFIG.get("exitBeforeInit"):
                sys.stderr.write("exiting before initialize\n")
                sys.stderr.flush()
                os._exit(5)
            time.sleep(float(CONFIG.get("initDelaySec", 0)))
            respond(message["id"], {
                "protocolVersion": CONFIG.get("protocolVersion", 1),
                "methods": CONFIG.get("methods", METHODS),
                "info": {"fixture": "echo_worker"},
            })
            if CONFIG.get("crashAfterInit"):
                os._exit(4)
            continue
        if threaded:
            threading.Thread(target=dispatch, args=(message,), daemon=True).start()
        else:
            dispatch(message)


if __name__ == "__main__":
    main()
