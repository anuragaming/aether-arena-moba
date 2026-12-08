# 🏟️ Aether Arena — MOBA 3D Online

Game MOBA 3D **5v5 nhiều người online** chạy hoàn toàn trên web: client **Three.js**, server quyền uy (authoritative) bằng **Cloudflare Workers + Durable Objects** + WebSocket. Cùng một engine mô phỏng chạy trong trình duyệt khi chơi với bot, nên chơi offline vẫn mượt mà không cần server.

> Lưu ý về "giống 100% Liên Minh": đây là game **tự sáng chế** lấy cảm hứng từ thể loại MOBA (3 đường, lính, trụ, quái rừng, rồng, nhà chính) chứ không dùng hình ảnh / tên tướng / bản đồ của bất kỳ game có bản quyền nào. Babylon.js **không** được nạp cùng lúc vì hai renderer WebGL sẽ tranh nhau context và nặng gấp đôi trên điện thoại — Three.js lo phần hình ảnh, phần "game logic" tách riêng để chạy trên Worker.

**Mô hình 3D** được làm theo bộ skill [cloudai-x/threejs-skills](https://github.com/cloudai-x/threejs-skills) (three.js **r186**): geometry thật chia sẻ qua cache (Capsule cho tay/chân có khớp háng–vai để chạy bộ có nhịp, Lathe cho áo choàng/trụ, Extrude cho kiếm/khiên/cánh rồng, Tube cho đuôi rồng/sói và dây cung), trụ gộp bằng `mergeGeometries`, toàn bộ cây/đá trang trí bằng `InstancedMesh` (1 draw call), vật liệu PBR chuẩn (đá có texture canvas sRGB, pha lê `MeshPhysicalMaterial`), environment PMREM + ACES tone mapping, đèn 3 điểm với shadow camera thu hẹp, vòng lặp `THREE.Timer` + `renderer.setAnimationLoop`.

## Tính năng

- **5v5 online thật**: tạo phòng nhận mã 4 ký tự, bạn bè nhập mã vào cùng trận. Phòng trống tự điền bot cả hai đội; người vào sau thay bot tại slot của mình.
- **3 đường** (Trên / Giữa / Dưới), **6 trụ mỗi đội** (ngoài → trong theo từng đường), **Nhà Chính** chỉ vỡ giáp khi một trụ trong đã sập.
- **Chế độ ARAM 1 đường**: cả trận đánh ở đường giữa, xuất phát cấp 3 với 1400 vàng, không có quái rừng, không hồi máu ở căn cứ — mua đồ khi đã chết, hồi phục bằng bình hồi máu 💚 trên đường, có nút tung tướng ngẫu nhiên 🎲 (bố cục/lối chơi lấy cảm hứng từ thể loại ARAM; toàn bộ model, icon và giao diện là tự tạo, không dùng tài sản của bất kỳ game có bản quyền nào).
- **Quái rừng**: Golem Xanh/Đỏ (bùa), Bầy Sói, Golem Đá, Bọ Cánh Cứng — hồi sinh theo thời gian; **🐉 Rồng Vực Thẳm** ở hố sông (+15% sức mạnh cho cả đội).
- **3 tướng**: Kiếm Sĩ (cận chiến), Pháp Sư, Xạ Thủ — mỗi tướng có Q W E R (R là chiêu cuối ra diện rộng).
- Đợt lính 25 giây/đường, lên cấp, vàng thụ động, hồi sinh tăng dần, mua đồ ở căn cứ (6 món cộng dồn).
- Minimap realtime, ping, kill-feed, thông báo First Blood / phá trụ / thắng thua.
- Chơi tốt trên **điện thoại** (joystick + nút kỹ năng) lẫn PC (chuột + WASD + QWER/1-4).
- Âm thanh tổng hợp bằng WebAudio, không cần file tài nguyên nào.

## Chạy thử ngay (chế độ Bot, không cần cài gì)

```bash
pnpm install   # hoặc npm install
pnpm dlx serve public
# mở http://localhost:3000 → chọn tướng → "Chơi với Bot"
```

## Chạy online trên máy bạn (Cloudflare Workers)

Cần tài khoản Cloudflare miễn phí (Workers + Durable Objects gói free chạy được cho phòng nhỏ/phạm vi bạn bè):

```bash
pnpm install
pnpm exec wrangler login   # đăng nhập trình duyệt 1 lần
pnpm run deploy            # wrangler deploy theo wrangler.toml
```

Xong sẽ có URL kiểu `https://aether-arena-moba.<tài-khoản>.workers.dev`. Mở lên, bấm **Tạo Phòng Online**, gửi mã 4 ký tự cho bạn bè — họ nhập mã ở màn hình chính là vào cùng trận.

> Môi trường Android/Termux **không** chạy được `wrangler dev` (workerd không hỗ trợ nền tảng Android), nên hãy deploy từ máy tính hoặc dùng GitHub Actions bên dưới.

### Deploy tự động bằng GitHub Actions

1. Tạo [API Token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) quyền *Edit Cloudflare Workers*.
2. Vào repo GitHub → **Settings → Secrets and variables → Actions**, thêm `CLOUDFLARE_API_TOKEN` và `CLOUDFLARE_ACCOUNT_ID`.
3. Tab **Actions → "Deploy to Cloudflare Workers" → Run workflow**.

## Kiến trúc

```
Trình duyệt (public/)
  js/main.js       Three.js renderer + HUD + input (PC & cảm ứng), 2 transport:
                   · local  — nạp thẳng roomCore chạy trong tab (chơi với bot)
                   · online — WebSocket tới Worker
  js/roomCore.js   Mô phỏng trận đấu thuần JS (không DOM/WebGL): tướng, lính,
                   trụ, quái, chiêu thức, bot AI, cửa hàng, thắng/thua
  js/sim.js        Hằng số bản đồ + chỉ số tướng/đồ dùng chung client & server

Cloudflare (worker.js + wrangler.toml)
  Worker           Phục vụ static client, cấp mã phòng (POST /api/room)
  Durable Object   1 object / phòng: tick mô phỏng 20Hz, broadcast snapshot
  "ArenaRoom"      cho mọi socket trong phòng (human thay bot khi vào/ra)
```

Client chỉ gửi *ý định* (di chuyển tới đâu, hướng ngắm, bấm chiêu nào, mua món gì); server tính toàn bộ kết quả nên sửa gói tin ở client không gian lận được đường dài. Match kết thúc khi Nhà Chính một đội bị phá; bấm **Chơi lại** sẽ reset trận trong cùng phòng.

## Điều khiển

| | Cách dùng |
|---|---|
| Di chuyển | Bấm chuột xuống đất / giữ **WASD** / joystick (điện thoại) / bấm minimap |
| Đánh thường | **Space** hoặc **J** (giữ) · nút ⚔️ trên điện thoại |
| Kỹ năng Q W E R | **Q**, chạm nhanh **W**, **E**, **R** — hoặc phím **1–4** |
| Cửa hàng | **B** · mua khi đứng ở căn cứ |
| Ping | Nút 📍 — báo vị trí cho đồng đội |

## Kiểm tra

```bash
npm test   # chạy mô phỏng headless 180 giây: lính, chiêu, lên cấp, cửa hàng, join/leave
npm run check  # cú pháp toàn bộ JS
```

## Giới hạn đã biết

- Chưa có xếp hạng / tài khoản / lưu hồ sơ — phòng là phiên chơi trực tiếp, hết người phòng tự hủy.
- Chưa có chat gõ chữ (có ping), chưa có replay.
- Bot đồng minh/đối thủ đóng vai trò lấp chỗ trống; càng nhiều người thật càng vui.
