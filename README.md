# Hotspot billing: M-Pesa + vouchers for an Airtel 5G wifi business

Customers join your wifi, a payment page opens, they pick a package, approve the M-Pesa prompt on their phone, and they are online within a few seconds. Cash customers use voucher codes you generate.

```
                       pays with M-Pesa
 Customer phone  ───────────────────────────►  Safaricom
      │                                            │ callback
      │ wifi                                       ▼
      ▼                                  ┌──────────────────┐
 Gateway router  ◄── "let this MAC in" ──│  Billing server  │  (this project)
 OpenWrt+openNDS      every 3 seconds    │  portal + admin  │
      │                                  └──────────────────┘
      │ cable
      ▼
 Airtel 5G router  (internet only)
```

The Airtel router can't charge customers or limit who connects. The **gateway router** in the middle does that. This project is the billing server plus a small script that runs on the gateway.

## 1. What you need

| Item | Notes |
|---|---|
| Gateway router | Any router on the OpenWrt supported list ([Table of Hardware](https://openwrt.org/toh/start)). Avoid models with 4 MB flash; openNDS needs room. |
| Server with a public https address | A small VPS (Ubuntu) is easiest. Safaricom must be able to reach it to send payment confirmations. |
| Safaricom Daraja account | https://developer.safaricom.co.ke. You need a Paybill or Till number and its Lipa na M-Pesa Online passkey. |
| Node.js 22.13 or newer | On the server. There are no other dependencies and nothing to `npm install`. |

## 2. Try it on your computer (no router, no Safaricom)

```
cp .env.example .env        # then edit the four "change-me" secrets (use: openssl rand -hex 24)
npm start
```

Open `http://localhost:3000/portal?mac=aa:bb:cc:dd:ee:01`. In mock mode, payments succeed after about 4 seconds (a number ending in `0000` simulates a cancelled prompt). Open `http://localhost:3000/admin` to see the dashboard. Without a router the customer stays on "Connecting you…", because nothing confirms the connection. To simulate the router:

```
curl -H "X-Gateway-Key: YOUR_GATEWAY_KEY" localhost:3000/api/gateway/sync
curl -X POST -H "X-Gateway-Key: YOUR_GATEWAY_KEY" "localhost:3000/api/gateway/ack?applied=1"
```

Run the automated checks with `npm test`.

## 3. Put the server online

On the VPS (Ubuntu), install Node 22, copy this folder to `/opt/hotspot-billing`, create `.env`, then:

```
# /etc/systemd/system/hotspot-billing.service
[Unit]
Description=Hotspot billing
After=network.target

[Service]
WorkingDirectory=/opt/hotspot-billing
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning src/index.js
Restart=always
User=www-data

[Install]
WantedBy=multi-user.target
```

```
sudo chown -R www-data /opt/hotspot-billing/data
sudo systemctl enable --now hotspot-billing
```

Put https in front with Caddy (it gets the certificate for you). `/etc/caddy/Caddyfile`:

```
wifi.example.com {
    reverse_proxy localhost:3000
}
```

Set `BASE_URL=https://wifi.example.com` and `TRUST_PROXY=1` in `.env`. **Back up `data/billing.db`** regularly; it holds your payment records.

## 4. Connect M-Pesa

1. On the Daraja portal create an app with the **Lipa na M-Pesa Online** product. Copy the consumer key, consumer secret, shortcode and passkey into `.env`.
2. Start with `MPESA_MODE=sandbox` and test with Safaricom's sandbox numbers.
3. For real money, use Safaricom's "Go Live" process, then set `MPESA_MODE=live` with your live credentials.
4. **Till number:** set `MPESA_TRANSACTION_TYPE=CustomerBuyGoodsOnline`, `MPESA_SHORTCODE` to your store number and `MPESA_PARTY_B` to your till number. **Paybill:** leave the default and put the Paybill in `MPESA_SHORTCODE`.

The server checks every payment three ways: a secret in the callback address, the amount paid against the package price, and a direct query to Safaricom if the callback is late. A customer who pays too little gets no access, and the order shows as "underpaid" in the dashboard.

## 5. Set up the gateway router

1. Flash OpenWrt, then plug the **Airtel router's LAN port into the gateway router's WAN port**. Customers connect to the gateway router's wifi.
2. **Turn off the Airtel router's own wifi** (or give it a private password). Otherwise customers can skip your payment page.
3. SSH into the gateway and install the packages:
   ```
   opkg update
   opkg install opennds curl ca-bundle
   ```
4. Edit `/etc/config/opennds` (option names can differ slightly between openNDS versions; check the "FAS" page of the openNDS docs for yours):
   ```
   config opennds
       option enabled '1'
       option gatewayname 'Mama Njeri WiFi'
       option fas_secure_enabled '1'
       option faskey 'any-long-random-text'
       option fasremotefqdn 'wifi.example.com'
       option fasport '443'
       option faspath '/portal'
   ```
5. Install the agent:
   ```
   scp gateway/wifi-agent.sh root@192.168.1.1:/usr/bin/wifi-agent.sh
   scp gateway/wifi-agent.init root@192.168.1.1:/etc/init.d/wifi-agent
   ```
   On the router, create `/etc/wifi-agent.conf`:
   ```
   SERVER_URL="https://wifi.example.com"
   GATEWAY_KEY="same value as GATEWAY_KEY in the server .env"
   INTERVAL=3
   ```
   Then `chmod +x /usr/bin/wifi-agent.sh /etc/init.d/wifi-agent && /etc/init.d/wifi-agent enable && /etc/init.d/wifi-agent start && /etc/init.d/opennds restart`.
6. Watch it work with `logread -f | grep wifi-agent`. The admin dashboard shows "Router online" once the agent has connected.

The agent runs `ndsctl auth <mac> <minutes> <up_kbps> <down_kbps> 0 0`. Run `ndsctl` with no arguments on your router to confirm those argument units match your openNDS version.

## 6. First live test

1. Create a 5 KES package in the admin page.
2. Join the wifi from a phone. The payment page should open by itself.
3. Pay with M-Pesa. Within about 10 seconds the page should say "You're online".
4. Check the Payments and Sessions tabs, then try a voucher on a second phone.
5. In Sessions, press Disconnect and confirm the phone loses internet.

## 7. Good to know

- Time runs from the moment of purchase, not while the phone is actively browsing.
- If a customer buys again while still online, the new time is added to what they have left.
- Access is tied to the phone's wifi address (MAC). If a customer turns "private wifi address" off and on, or forgets the network, they may need to use their M-Pesa receipt or ask you for a voucher. The Sessions page shows who has what.
- STK push works for M-Pesa numbers only. Airtel Money customers can buy a voucher from you instead.
- Admin login is locked after 6 wrong attempts per 15 minutes per address. Keep `ADMIN_PASSWORD` long.

## Files

```
src/server.js      portal, M-Pesa callback, router and admin endpoints
src/mpesa.js       Daraja STK push + query (and mock mode)
src/db.js          SQLite tables and the "give access" logic
public/portal.html what customers see
public/admin.html  your dashboard
gateway/           script that runs on the OpenWrt router
tests/             npm test
```
