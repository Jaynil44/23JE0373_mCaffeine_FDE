#!/usr/bin/env bash
# End-to-end check of every server-enforced rule, with curl, against a running deployment.
#   bash scripts/verify.sh                                   # live URL
#   bash scripts/verify.sh http://localhost:3000             # local
# Needs: bash, curl, grep. Uses "Accept: application/json" so the app answers in JSON.
# Creates TEST-... POs (they stay, as approved/rejected examples) and deletes the sample-PDF drafts it uploads.
set -u
BASE="${1:-${BASE_URL:-https://po-approvals-23je0373.onrender.com}}"
PW="${PASSWORD:-PepTest@2026}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
RUN="$(date +%s)"
PASS=0; FAIL=0
J=(-H "Accept: application/json")

green() { printf '\033[32m%s\033[0m\n' "$*"; }
red() { printf '\033[31m%s\033[0m\n' "$*"; }
check() { # name expected actual
  if [ "$2" = "$3" ]; then PASS=$((PASS + 1)); green "PASS  $1 (got $3)"; else FAIL=$((FAIL + 1)); red "FAIL  $1 (expected $2, got $3)"; fi
}
check_has() { # name needle file
  if grep -q -- "$2" "$3"; then PASS=$((PASS + 1)); green "PASS  $1"; else FAIL=$((FAIL + 1)); red "FAIL  $1 (missing: $2)"; head -c 400 "$3"; echo; fi
}
check_not() { # name needle file
  if grep -q -- "$2" "$3"; then FAIL=$((FAIL + 1)); red "FAIL  $1 (should not contain: $2)"; else PASS=$((PASS + 1)); green "PASS  $1"; fi
}
# req USER METHOD PATH [curl args...]  -> prints HTTP status; body in $TMP/body
req() {
  local user="$1" method="$2" path="$3"; shift 3
  local jar=(); [ "$user" != "-" ] && jar=(-b "$TMP/$user.jar")
  curl -s -m 180 -o "$TMP/body" -w '%{http_code}' -X "$method" "${J[@]}" "${jar[@]}" "$@" "$BASE$path"
}
json_id() { grep -o '"id":[0-9]*' "$TMP/body" | head -1 | cut -d: -f2; }
new_po() { # user -> id of a new manual draft
  req "$1" POST /pos/manual >/dev/null; json_id
}
fill_po() { # user id number total qty price linetotal -> status
  # A leading R: means "prefix the rupee sign"; sent percent-encoded (pure ASCII) so no shell/OS codepage can mangle it.
  local p6=(--data-urlencode "lines[0][unit_price]=$6"); case "$6" in R:*) p6=(--data "lines%5B0%5D%5Bunit_price%5D=%E2%82%B9${6#R:}");; esac
  req "$1" POST "/pos/$2" --data-urlencode "po_number=$3" --data-urlencode "po_date=15/11/2026" \
    --data-urlencode "vendor_name=Verify Vendor Pvt Ltd" --data-urlencode "total=$4" \
    --data-urlencode "lines[0][sku]=MC-001" --data-urlencode "lines[0][description]=Body Wash 200ml" \
    --data-urlencode "lines[0][quantity]=$5" "${p6[@]}" --data-urlencode "lines[0][line_total]=$7"
}

echo "Verifying $BASE (run $RUN)"
echo "-- waking the service (free tier may take up to a minute)"
for i in $(seq 1 12); do
  code=$(curl -s -m 60 -o "$TMP/body" -w '%{http_code}' "$BASE/health"); [ "$code" = "200" ] && break; sleep 5
done
check "/health returns 200" 200 "$code"
check_has "/health reports db ok" '"db":"ok"' "$TMP/body"

echo "-- Rule 1: no login -> 401"
check "GET / without login" 401 "$(req - GET /)"
check "GET /pos/1 without login" 401 "$(req - GET /pos/1)"
check "POST approve without login" 401 "$(req - POST /pos/1/approve)"
check "forged session cookie" 401 "$(curl -s -o /dev/null -w '%{http_code}' "${J[@]}" -b 'session=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOjF9.bad' "$BASE/")"
check "wrong password" 401 "$(curl -s -o /dev/null -w '%{http_code}' "${J[@]}" --data-urlencode username=creator1 --data-urlencode password=wrong "$BASE/login")"
for u in creator1 creator2 approver1 lead1; do
  check "login $u" 200 "$(curl -s -o /dev/null -w '%{http_code}' "${J[@]}" -c "$TMP/$u.jar" --data-urlencode "username=$u" --data-urlencode "password=$PW" "$BASE/login")"
done

echo "-- Checks block submit"
B=$(new_po creator1)
check "draft with mismatched totals is still saved" 200 "$(fill_po creator1 "$B" "TEST-$RUN-B" "5,000.00" 10 100 1000)"
check "submit blocked by failing checks" 400 "$(req creator1 POST "/pos/$B/submit")"
check_has "error explains the PO total mismatch" "add up to" "$TMP/body"
E=$(new_po creator1)
check "submit of an empty draft blocked" 400 "$(req creator1 POST "/pos/$E/submit")"

echo "-- Rule 4: creators only see their own POs (404, not 403)"
A=$(new_po creator1)
check "creator1 fills a valid draft (₹ / Rs. formats)" 200 "$(fill_po creator1 "$A" "TEST-$RUN-A" "Rs. 1,000" 10 "R:100.00" "INR 1,000")"
check "creator2 opens creator1's PO" 404 "$(req creator2 GET "/pos/$A")"
check "creator2 edits creator1's PO" 404 "$(fill_po creator2 "$A" "X-$RUN" 1 1 1 1)"
check "creator2 submits creator1's PO" 404 "$(req creator2 POST "/pos/$A/submit")"
check "creator2 opens creator1's PDF link" 404 "$(req creator2 GET "/pos/$A/pdf")"
req creator2 GET / >/dev/null; check_not "creator2's list doesn't include creator1's PO" "TEST-$RUN-A" "$TMP/body"
check "approver1 can't open creator1's DRAFT" 404 "$(req approver1 GET "/pos/$B")"

echo "-- Submit, then locked"
check "creator1 submits valid PO" 200 "$(req creator1 POST "/pos/$A/submit")"
check "edit of a SUBMITTED PO" 409 "$(fill_po creator1 "$A" "TEST-$RUN-A" 1000 10 100 1000)"
check "second submit" 409 "$(req creator1 POST "/pos/$A/submit")"

echo "-- Rule 2 + 7: only approvers decide; approvers don't edit"
check "creator1 approves (not an approver)" 403 "$(req creator1 POST "/pos/$A/approve")"
check "creator2 rejects (not an approver)" 403 "$(req creator2 POST "/pos/$A/reject" --data-urlencode "reason=no")"
check "approver1 edits PO contents" 403 "$(fill_po approver1 "$A" "TEST-$RUN-A" 1 1 1 1)"
req approver1 GET / >/dev/null; check_has "approver1's queue shows the SUBMITTED PO" "TEST-$RUN-A" "$TMP/body"

echo "-- Rule 6 + 5: reason required; atomic single decision"
check "reject without reason" 400 "$(req approver1 POST "/pos/$A/reject")"
check "reject with blank reason" 400 "$(req approver1 POST "/pos/$A/reject" --data-urlencode "reason=   ")"
check "approver1 approves SUBMITTED PO" 200 "$(req approver1 POST "/pos/$A/approve")"
check "second approve" 409 "$(req approver1 POST "/pos/$A/approve")"
check "reject after approval" 409 "$(req approver1 POST "/pos/$A/reject" --data-urlencode "reason=late")"
check "edit of an APPROVED PO" 409 "$(fill_po creator1 "$A" "TEST-$RUN-A" 1000 10 100 1000)"
check "delete of an APPROVED PO" 409 "$(req creator1 POST "/pos/$A/delete")"
req creator1 GET "/pos/$A" >/dev/null
check_has "history has SUBMIT" '"action":"SUBMIT"' "$TMP/body"
check_has "history has APPROVE by approver1" '"username":"approver1"' "$TMP/body"

echo "-- Rule 3: nobody decides their own PO (lead1 = Creator + Approver)"
L=$(new_po lead1)
fill_po lead1 "$L" "TEST-$RUN-L" 1000 10 100 1000 >/dev/null
check "lead1 submits own PO" 200 "$(req lead1 POST "/pos/$L/submit")"
check "lead1 approves own PO" 403 "$(req lead1 POST "/pos/$L/approve")"
check "lead1 rejects own PO" 403 "$(req lead1 POST "/pos/$L/reject" --data-urlencode "reason=self")"
C=$(new_po creator1)
fill_po creator1 "$C" "TEST-$RUN-C" 1000 10 100 1000 >/dev/null
req creator1 POST "/pos/$C/submit" >/dev/null
check "lead1 approves someone else's PO" 200 "$(req lead1 POST "/pos/$C/approve")"
check "approver1 approves lead1's PO" 200 "$(req approver1 POST "/pos/$L/approve")"

echo "-- Atomic approve: two approvers click at the same moment"
P=$(new_po creator1)
fill_po creator1 "$P" "TEST-$RUN-P" 1000 10 100 1000 >/dev/null
req creator1 POST "/pos/$P/submit" >/dev/null
curl -s -o /dev/null -w '%{http_code}\n' "${J[@]}" -b "$TMP/approver1.jar" -X POST "$BASE/pos/$P/approve" > "$TMP/r1" &
curl -s -o /dev/null -w '%{http_code}\n' "${J[@]}" -b "$TMP/lead1.jar" -X POST "$BASE/pos/$P/approve" > "$TMP/r2" &
wait
check "simultaneous approvals: exactly one wins, the other gets 409" "200 409" "$(cat "$TMP/r1" "$TMP/r2" | tr -d '\r' | sort | tr '\n' ' ' | sed 's/ $//')"
req creator1 GET "/pos/$P" >/dev/null
check "only one APPROVE written to history" 1 "$(grep -o '"action":"APPROVE"' "$TMP/body" | wc -l | tr -d ' ')"

echo "-- Browser pages render (HTML)"
for p in / /pos/new "/pos/$A" "/pos/$P"; do
  check "HTML $p" 200 "$(curl -s -o "$TMP/page" -w '%{http_code}' -H 'Accept: text/html' -b "$TMP/creator1.jar" "$BASE$p")"
done
check_has "PO page shows action history" "Action history" "$TMP/page"
check_not "no stack traces in pages" "at Object\.\|node_modules" "$TMP/page"
check "HTML 404 page for unknown id" 404 "$(curl -s -o "$TMP/page" -w '%{http_code}' -H 'Accept: text/html' -b "$TMP/creator1.jar" "$BASE/pos/999999")"
check_not "404 page has no stack trace" "at Object\.\|node_modules" "$TMP/page"

echo "-- Reject -> edit -> resubmit"
D=$(new_po creator1)
fill_po creator1 "$D" "TEST-$RUN-D" 1000 10 100 1000 >/dev/null
req creator1 POST "/pos/$D/submit" >/dev/null
check "approver1 rejects with reason" 200 "$(req approver1 POST "/pos/$D/reject" --data-urlencode "reason=Rate for MC-001 should be 95")"
check "creator1 edits REJECTED PO" 200 "$(fill_po creator1 "$D" "TEST-$RUN-D" 950 10 95 950)"
check "creator1 resubmits" 200 "$(req creator1 POST "/pos/$D/submit")"
req creator1 GET "/pos/$D" >/dev/null
check_has "history has REJECT with reason" 'Rate for MC-001 should be 95' "$TMP/body"
check_has "history has RESUBMIT" '"action":"RESUBMIT"' "$TMP/body"

echo "-- Duplicate PO numbers (DB unique constraint)"
check "renaming a draft to an existing number" 400 "$(fill_po creator1 "$B" "test-$RUN-a " 1000 10 100 1000)"
check_has "message says it already exists" "already exists" "$TMP/body"
check_not "message doesn't reveal the owner" "creator1\|Creator One" "$TMP/body"

echo "-- Malformed input never crashes (no 500s)"
check "quantity too large for the column" 400 "$(fill_po creator1 "$B" "TEST-$RUN-B" 1000 3000000000 100 1000)"
check_has "explains the quantity limit" "whole number up to" "$TMP/body"
check "NUL byte in vendor name is stripped" 200 "$(req creator1 POST "/pos/$B" --data "po_number=TEST-$RUN-B&vendor_name=Acme%00Ltd&total=1000")"
check "array instead of text for po_number" 200 "$(req creator1 POST "/pos/$B" --data "po_number[]=X&po_number[]=Y&vendor_name=Acme")"
check "very long invalid date is answered (message trimmed)" 400 "$(req creator1 POST "/pos/$B" --data-urlencode "po_date=$(printf 'x%.0s' $(seq 1 3000))")"
check "echoed value is capped" 1 "$(grep -c 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx…' "$TMP/body")"
Q=$(new_po creator1)
fill_po creator1 "$Q" "TEST-$RUN-Q" 1000 10 100 1000 >/dev/null
req creator1 POST "/pos/$Q/submit" >/dev/null
check "JSON object as reject reason is not a reason" 400 "$(req approver1 POST "/pos/$Q/reject" -H 'Content-Type: application/json' --data '{"reason":{}}')"
check "JSON string reason works" 200 "$(req approver1 POST "/pos/$Q/reject" -H 'Content-Type: application/json' --data '{"reason":"Wrong vendor"}')"

echo "-- Sample PDFs"
up() { req "$1" POST /pos/upload -F "pdf=@$ROOT/samples/$2"; }
check "upload sample_1" 201 "$(up creator1 sample_1_digital.pdf)"
S1=$(json_id); cp "$TMP/body" "$TMP/s1"
check_has "sample_1 read from text layer" '"extraction_method":"text_layer"' "$TMP/s1"
check_has "sample_1 vendor" '"vendor_name":"ABC Industries"' "$TMP/s1"
check_has "sample_1 date stored ISO" '"po_date":"2026-11-15"' "$TMP/s1"
check_has "sample_1 total in paise" '"total_paise":25420000' "$TMP/s1"
check "sample_1 has 5 line items" 5 "$(grep -o '"sku"' "$TMP/s1" | wc -l | tr -d ' ')"
check_has "sample_1 wrapped description merged" 'Arabica Extract and Walnut Shell 250g' "$TMP/s1"
req creator1 GET "/pos/$S1" >/dev/null
if grep -q '"duplicate_of":null' "$TMP/s1"; then
  check_has "sample_1 checks pass (totals match)" '"lineItemsStatus":"Totals match"' "$TMP/body"
  check_has "sample_1 all checks ok" '"ok":true' "$TMP/body"
else
  echo "   (PO-2026-001 already existed before this run; sample_1 itself was flagged as a duplicate)"
fi
check "sample_1 original PDF opens via signed link" 302 "$(req creator1 GET "/pos/$S1/pdf")"
check "upload sample_3 (re-sent copy)" 201 "$(up creator2 sample_3_resent.pdf)"
S3=$(json_id)
check_has "sample_3 flagged as duplicate" '"duplicate_of":"PO-2026-001"' "$TMP/body"
check_not "duplicate message doesn't name the other creator" "creator1" "$TMP/body"
check "sample_3 draft can't be submitted" 400 "$(req creator2 POST "/pos/$S3/submit")"
check "upload sample_2" 201 "$(up creator1 sample_2_mismatch.pdf)"
S2=$(json_id)
check_has "sample_2 parsed P.O. # label" '"po_number":"PO-2026-003"' "$TMP/body"
check "sample_2 submit blocked" 400 "$(req creator1 POST "/pos/$S2/submit")"
check_has "sample_2 mismatch explained" 'add up to .*1,24,500.00, but the PO total is .*1,42,500.00' "$TMP/body"
echo "   (sample_4 may take up to ~90 s on the free tier while OCR runs)"
check "upload sample_4 (garbled text layer)" 201 "$(up creator1 sample_4_garbled.pdf)"
S4=$(json_id); cp "$TMP/body" "$TMP/s4"
if grep -q '"extraction_method":"ocr"' "$TMP/s4"; then
  check_has "sample_4 read with OCR: PO number" '"po_number":"PO-2026-005"' "$TMP/s4"
  check_has "sample_4 OCR: Grand Total" '"total_paise":19140000' "$TMP/s4"
  req creator1 GET "/pos/$S4" >/dev/null
  check_has "sample_4 OCR result passes the same checks" '"lineItemsStatus":"Totals match"' "$TMP/body"
else
  check_has "sample_4 unreadable -> manual entry" '"extraction_method":"manual"' "$TMP/s4"
  check_has "sample_4 says it can't be read automatically" "can't be read automatically" "$TMP/s4"
  check_has "sample_4 form left empty" '"po_number":null' "$TMP/s4"
fi
check "non-PDF upload rejected" 400 "$(printf 'hello' > "$TMP/x.pdf"; req creator1 POST /pos/upload -F "pdf=@$TMP/x.pdf")"
check "approver can't upload" 403 "$(up approver1 sample_1_digital.pdf)"

echo "-- Cleanup: delete the sample drafts (never submitted)"
for pair in "creator1 $S1" "creator2 $S3" "creator1 $S2" "creator1 $S4" "creator1 $B" "creator1 $E"; do
  set -- $pair; [ $# -eq 2 ] && check "delete draft #$2" 200 "$(req "$1" POST "/pos/$2/delete")"
done

echo
echo "Result: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
