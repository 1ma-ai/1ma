# Sourced by setup.sh. Lets in only SSH, the tunnel's control port and HTTPS;
# other rules are removed one by one while the firewall stays on, so a run cut
# short never leaves the VPS unfiltered.
firewall() {
  local allowed=("allow 22/tcp" "allow 443/tcp" "allow 7000/tcp") rule want keep
  ufw default deny incoming
  ufw default allow outgoing
  for rule in "${allowed[@]}"; do ufw $rule; done
  ufw --force enable
  local listed extra
  listed="$(ufw show added)" || { echo "cannot list the firewall rules" >&2; return 1; }
  while read -r rule; do
    keep=no
    for want in "${allowed[@]}"; do [[ "$rule" == "$want" ]] && keep=yes; done
    [[ $keep == yes ]] || ufw delete $rule
  done < <(sed -n 's/^ufw //p' <<<"$listed")
  listed="$(ufw show added)" || { echo "cannot list the firewall rules" >&2; return 1; }
  extra="$(sed -n 's/^ufw //p' <<<"$listed" | grep -vxF -e "${allowed[0]}" -e "${allowed[1]}" -e "${allowed[2]}" || true)"
  [[ -z "$extra" ]] || { echo "firewall rules left: $extra" >&2; return 1; }
}
