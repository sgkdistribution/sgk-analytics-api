# ===========================================================================
# CLOUDSHELL STEP FOR deploy/link-dashboards.sh — paste ALL of this into AWS
# CloudShell (Stockholm, eu-north-1). It only READS; it changes nothing.
#
# For each company below it finds the company's account(s) in the portal and
# whether anybody logs into each, then prints ONE line to paste into Lightsail.
# Each client name was read off that company's own Power BI report.
# ===========================================================================
python3 - <<'PY'
import base64, json, re, subprocess, sys, zlib

COMPANIES = [
    # (name,                          client name(s) in the delivery system,  other names it goes by)
    ("Kove Ltd",                       ["Kove Limited"],                    []),
    ("Appliance Centre",               ["Appliance Centre Ltd"],            []),
    ("Exquisite Beds",                 ["Exquisite Beds"],                  []),
    ("Trampoline Ltd",                 ["Trampoline Ltd."],                 ["TrampolinesUK"]),
    ("Emporium Pine Ltd",              ["Emporium Pine Ltd"],               []),
    ("Direct Furniture Suppliers Ltd", ["Direct Furniture Suppliers LTD"],  ["Direct Furniture"]),
    ("Highgrove Beds Ltd",             ["Highgrovebeds Ltd"],               []),
    ("Luff Sleep Ltd",                 ["Luff Sleep Ltd"],                  []),
    ("We Tree Kings",                  ["We Tree Kings"],                   []),
]
REGION = "eu-north-1"

def aws(*args):
    p = subprocess.run(["aws", *args, "--region", REGION, "--output", "json"], capture_output=True, text=True)
    if p.returncode:
        sys.exit("\nAWS refused: " + (p.stderr.strip() or "no reason given")[:400] + "\nNothing was changed.")
    return json.loads(p.stdout or "{}") or {}

# One company, however it is written: "Kove Ltd" = "Kove" = "Kove Limited",
# "Highgrove Beds" = "Highgrovebeds", "Trampoline" = "TrampolinesUK",
# "Grass & Carpet" = "Grass and Carpet". The same rule runs on the box.
TAIL = ("limited", "ltd", "plc", "llp", "inc", "uk")
def core(s):
    w = [x for x in re.split(r"[^a-z0-9]+", (s or "").lower()) if x and x != "and"]
    if len(w) > 1 and w[0] == "the":
        w = w[1:]
    j, cut = "".join(w), True
    while cut:
        cut = False
        for t in TAIL:
            if j.endswith(t) and len(j) - len(t) >= 3:
                j, cut = j[: -len(t)], True
    return j
def alike(a, b):
    x, y = core(a), core(b)
    return bool(x) and bool(y) and (x == y or x + "s" == y or y + "s" == x or x + "es" == y or y + "es" == x)

# Every Cognito group: a portal account people log into has a company_<id> group.
groups = set()
for pool in aws("cognito-idp", "list-user-pools", "--max-results", "60").get("UserPools", []):
    for g in aws("cognito-idp", "list-groups", "--user-pool-id", pool["Id"]).get("Groups", []):
        groups.add(g["GroupName"])

# The portal's company table. If there is more than one (a test copy), the live
# one is the one whose companies people log into.
best = None
for t in aws("dynamodb", "list-tables").get("TableNames", []):
    if not t.startswith("Company-"):
        continue
    items = aws("dynamodb", "scan", "--table-name", t, "--projection-expression", "#i,#n,#a",
                "--expression-attribute-names", '{"#i":"id","#n":"name","#a":"archived"}').get("Items", [])
    rows = [(i.get("id", {}).get("S", ""), i.get("name", {}).get("S", ""), bool(i.get("archived", {}).get("BOOL")))
            for i in items]
    rows = [r for r in rows if r[0] and r[1]]
    used = sum(1 for r in rows if "company_" + r[0] in groups)
    if best is None or (used, len(rows)) > (best[1], len(best[2])):
        best = (t, used, rows)
if not best:
    sys.exit("\nNo portal company table in Stockholm (eu-north-1). Nothing was changed.")
table, _, rows = best
print(f"\nPortal companies: {len(rows)}  (table {table})\n")

out = []
for label, names, aka in COMPANIES:
    hits = [r for r in rows if any(alike(r[1], n) for n in [label, *names, *aka])]
    if not hits:
        first = next((w for w in re.split(r"[^a-z0-9]+", label.lower()) if len(w) >= 4), "")
        near = sorted({r[1] for r in rows if first and first in core(r[1])})[:4]
        print(f"  {label:31}  NOT IN THE PORTAL" + (f"   closest: {', '.join(near)}" if near else ""))
        continue
    accts = [[r[0], r[1], int("company_" + r[0] in groups), int(r[2])] for r in hits]
    for i, a in enumerate(accts):
        state = "archived" if a[3] else ("people log in" if a[2] else "nobody logs in yet")
        print(f"  {label if i == 0 else '':31}  {a[1]}  ·  {a[0]}  ·  {state}")
    out.append({"l": label, "k": names, "a": accts})

if not out:
    sys.exit("\nNone of them is in the portal yet. Nothing was changed.")
code = base64.urlsafe_b64encode(zlib.compress(json.dumps({"v": 1, "c": out}, separators=(",", ":")).encode(), 9)).decode().rstrip("=")
print("\nCOPY THIS WHOLE LINE AND PASTE IT INTO LIGHTSAIL:\n")
print("cd /opt/sgk-analytics-api && sudo git fetch origin && sudo git reset --hard origin/main && "
      "sudo chown -R ubuntu:ubuntu /opt/sgk-analytics-api && "
      "sudo bash /opt/sgk-analytics-api/deploy/link-dashboards.sh SGK1." + code)
print()
PY
