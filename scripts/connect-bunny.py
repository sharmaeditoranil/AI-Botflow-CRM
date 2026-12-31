#!/usr/bin/env python3
"""Connects chat photos, videos and files to Bunny.net. Run on the server:

    python3 /root/wacrm/scripts/connect-bunny.py

Asks only for the Bunny account API key, which is used once and not saved.
Creates the storage zone (Singapore) and the pull zone, or reuses them on a
second run, tests them with a small file, and only then saves the settings
and restarts the app. If any step fails, the app's settings stay as they were.
"""
import getpass
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.bunny.net"
PREFIX = "aibotflowmedia"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENV_FILE = os.path.join(ROOT, ".env.local")
# What happened on each run, for support. Never contains the key.
LOG_FILE = "/root/bunny-connect.log"
# File types the browser may download across sites (CORS).
CORS_TYPES = (
    "jpg jpeg png webp gif heic mp4 3gp mov ogg oga opus mp3 m4a aac amr "
    "pdf doc docx xls xlsx ppt pptx txt zip apk"
).split()


class Stop(Exception):
    """A problem to show the user in plain words."""


class BadKey(Stop):
    """Bunny rejected the key itself."""


def say(text):
    print(text, flush=True)
    try:
        with open(LOG_FILE, "a") as f:
            f.write(time.strftime("%F %T ") + text.strip() + "\n")
    except OSError:
        pass


def call(method, url, key=None, body=None, content_type="application/json"):
    """Returns (status, bytes); HTTP errors are returned, not raised."""
    headers = {"Accept": "*/*"}
    if key:
        headers["AccessKey"] = key
    if body is not None:
        headers["Content-Type"] = content_type
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=40) as res:
            return res.status, res.read()
    except urllib.error.HTTPError as err:
        return err.code, err.read()
    except (urllib.error.URLError, TimeoutError) as err:
        raise Stop(f"Could not reach Bunny ({err}). Please try again.")


def api(method, path, key, data=None):
    status, raw = call(method, API + path, key, None if data is None else json.dumps(data).encode())
    if status == 401:
        raise BadKey("Bunny did not accept this API key.")
    if status == 403:
        what = ("create" if method == "POST" else "read") + (" a pull zone" if "pullzone" in path else " a storage zone")
        raise Stop(f"This key may not {what}. Use the main key from Account > API key, which can do everything.")
    if status not in (200, 201):
        try:
            message = json.loads(raw).get("Message") or ""
        except ValueError:
            message = ""
        raise Stop(f"Bunny answered with error {status}. {message}".strip())
    try:
        return json.loads(raw)
    except ValueError:
        return None  # some successful calls answer with an empty body


def list_all(path, key):
    """Bunny answers with a plain list, or an object holding it in Items."""
    data = api("GET", path, key)
    if isinstance(data, dict):
        data = data.get("Items")
    return [item for item in data or [] if isinstance(item, dict)]


def find_storage(key):
    return next((z for z in list_all("/storagezone", key)
                 if (z.get("Name") or "").startswith(PREFIX) and not z.get("Deleted")), None)


def find_pull(key, zone):
    return next((p for p in list_all("/pullzone", key) if p.get("StorageZoneId") == zone["Id"]), None)


def find_or_create_zones(key):
    zone = find_storage(key)
    if zone:
        say(f"  Using existing storage zone {zone['Name']}")
    else:
        api("POST", "/storagezone", key,
            {"Name": PREFIX + secrets.token_hex(3), "Region": "SG", "ZoneTier": 0})
        zone = find_storage(key)
        if not zone:
            raise Stop("The storage zone was created but is not listed yet. Run this again in a minute.")
        say(f"  Storage zone created: {zone['Name']} (Singapore)")

    if not zone.get("Password"):
        say("  Bunny does not share the storage password with this kind of key.\n"
            f"  Open Storage > {zone['Name']} > FTP & API Access and copy the Password.")
        zone["Password"] = clean_key(getpass.getpass("Paste that password and press Enter (it stays hidden): "))
        if not zone["Password"] or zone["Password"] == key:
            raise Stop("That was not the storage password.")
    zone["StorageHostname"] = zone.get("StorageHostname") or "sg.storage.bunnycdn.com"

    pull = find_pull(key, zone)
    if pull:
        say(f"  Using existing pull zone {pull['Name']}")
    else:
        api("POST", "/pullzone", key, {
            "Name": zone["Name"], "OriginType": 2, "StorageZoneId": zone["Id"], "Type": 0,
            "EnableGeoZoneASIA": True, "EnableGeoZoneEU": True, "EnableGeoZoneUS": True,
            "EnableGeoZoneSA": False, "EnableGeoZoneAF": False,
            "EnableAccessControlOriginHeader": True,
            "AccessControlOriginHeaderExtensions": CORS_TYPES,
        })
        pull = find_pull(key, zone)
        if not pull:
            raise Stop("The pull zone was created but is not listed yet. Run this again in a minute.")
        say(f"  Pull zone created: {pull['Name']}")
    hosts = pull.get("Hostnames") or []
    host = next((h["Value"] for h in hosts if h.get("IsSystemHostname")), f"{pull['Name']}.b-cdn.net")
    return zone, host


def check(zone, host, attempts=18, wait=5):
    """Upload, open through the public address, delete."""
    name = f"connection-test-{secrets.token_hex(4)}.txt"
    url = f"https://{zone['StorageHostname']}/{zone['Name']}/{name}"
    for left in range(attempts, 0, -1):
        status, _ = call("PUT", url, zone["Password"], b"ok", "text/plain")
        if status == 201:
            break
        if status == 401 and left <= attempts - 3:
            raise Stop("Bunny did not accept the storage password.")
        if left == 1:
            raise Stop(f"Test upload failed (error {status}).")
        time.sleep(wait)
    try:
        for _ in range(attempts):
            status, seen = call("GET", f"https://{host}/{name}?t={secrets.token_hex(3)}")
            if status == 200 and seen == b"ok":
                return
            time.sleep(wait)
        raise Stop(f"The upload works, but https://{host} does not show the file yet. "
                   "Wait 5 minutes and run this again.")
    finally:
        call("DELETE", url, zone["Password"])


def save(zone, host, env_file=ENV_FILE):
    values = {
        "BUNNY_STORAGE_ZONE": zone["Name"],
        "BUNNY_STORAGE_PASSWORD": zone["Password"],
        "BUNNY_STORAGE_HOST": zone["StorageHostname"],
        "BUNNY_CDN_URL": f"https://{host}",
    }
    for value in values.values():
        if not re.fullmatch(r"[A-Za-z0-9._:/-]+", value):
            raise Stop("Bunny returned an unexpected value.")
    with open(env_file) as f:
        lines = [line for line in f.read().splitlines() if not line.startswith("BUNNY_")]
    lines += [f"{name}={value}" for name, value in values.items()]
    shutil.copy2(env_file, env_file + ".before-bunny")
    os.chmod(env_file + ".before-bunny", 0o600)
    tmp = env_file + ".new"
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        f.write("\n".join(lines) + "\n")
    os.replace(tmp, env_file)


def clean_key(typed):
    """Drops spaces and the invisible characters some terminals add on paste."""
    typed = re.sub(r"\x1b\[[0-9;]*[~A-Za-z]", "", typed)
    key = re.sub(r"[^A-Za-z0-9_-]", "", typed)
    # The hidden field makes people paste two or three times; keep one copy.
    repeated = re.fullmatch(r"(.{20,}?)\1+", key)
    return repeated.group(1) if repeated else key


def describe(key):
    """What arrived, without showing it."""
    kind = "a limited (scoped) key" if key.startswith("bnyscpd_") else "a main account key"
    return f"received {len(key)} characters, looks like {kind}."


def ask_key(attempts=20):
    for _ in range(attempts):
        key = clean_key(getpass.getpass("MAIN API key paste karke Enter dabaiye (screen par dikhegi nahi): "))
        if not key:
            say("  Kuch paste nahi hua. Dobara kijiye.\n")
            continue
        say(f"  Key {describe(key)}")
        if key.startswith("bnyscpd_"):
            # Bunny hides the storage password from scoped keys.
            say("  Yeh PURANI (limited) key hai, isse kaam nahi hoga.\n"
                "  Browser me: Account > API Key page > copy icon dabaiye, phir yahan paste kijiye.\n")
            continue
        try:
            api("GET", "/storagezone", key)
            say("  Key sahi hai.")
            return key
        except BadKey:
            say("  Bunny ne yeh key nahi mani. API Key page ke copy icon se dobara copy kijiye.\n")
    raise Stop("No working key was entered.")


def main():
    say("\nBunny.net connection\n--------------------")
    key = ask_key()
    say("\n1/3 Creating the storage...")
    zone, host = find_or_create_zones(key)
    say("2/3 Testing upload and viewing (2-3 minute, window band mat kijiye)...")
    check(zone, host)
    say("3/3 Saving and restarting the CRM...")
    save(zone, host)
    subprocess.run(["docker", "compose", "--env-file", ".env.local", "up", "-d"],
                   cwd=ROOT, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    say("\nDONE. New photos, videos and files now go to Bunny.net.\n")


if __name__ == "__main__":
    try:
        main()
    except Stop as problem:
        say(f"\nNOT CONNECTED: {problem}\nThe CRM keeps working as before.\n")
        sys.exit(1)
    except KeyboardInterrupt:
        say("\nStopped. The CRM keeps working as before.\n")
        sys.exit(1)
    except EOFError:
        say("\nThe window was closed before a key was entered.\n")
        sys.exit(1)
    except Exception as err:  # keep a trace of anything unexpected
        say(f"\nNOT CONNECTED: unexpected problem ({type(err).__name__}: {err}).\n")
        sys.exit(1)
