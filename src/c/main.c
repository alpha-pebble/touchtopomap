#include <pebble.h>

// ============================================================================
// TouchTopoMap — a touch map for Pebble Time 2 (emery) and the phone it is paired to.
//
// The watch owns no geography. It holds rectangles of palette indices, an
// offset in pixels, and a few integers the phone sends alongside: centimetres
// per pixel for the scale bar, and where to put the GPS dot. Everything that
// needs a latitude happens on the phone, where it can be tested.
//
//   drag        pan (the watch moves its own copy; the phone catches up)
//   UP          zoom out        DOWN  zoom in
//   SELECT      centre on my position
//   SELECT long lock to my position: it stays centred as you walk
//   UP long     about: what the buttons do, whose map this is
//   BACK        exit
//
// Measured on the real hardware, and the reason this file looks the way it does:
// a full-screen unpack is 1.8 ms against a 39 ms display ceiling, so one plain
// per-pixel blit handles pan, clipping and zoom preview together. Touch arrives
// at 73/s, so redraws are coalesced into a 40 ms timer.
// ============================================================================

#define APP_NAME    "TouchTopoMap"
#define APP_VERSION "1.5.2"

#define FW 200                       // emery screen, also the full frame size
#define FH 228
#define VOID_COLOR   0xea            // light grey: "no map here (yet)"
#define REDRAW_MS    40              // 25 fps is the display's ceiling
#define ZOOM_DEBOUNCE_MS 250
#define INERTIA_MS   40
#define PAN_REFRESH  48              // pixels of drag before asking for a new frame
#define MID_DRAG_MS  800             // ...and no faster than a frame can cross the link
#define FOLLOW_SLACK 40              // how far the dot may drift before lock re-centres
#define FOLLOW_MS    4000            // ...and how often it is allowed to
#define TOAST_MS     2000
#define CREDIT_MS    6000            // the map licence asks for five seconds in plain sight
#define DOT_STALE_S  180             // the phone says so when the fix gets this old
#define MAX_SHIFT    2
#define Z_MIN 10
#define Z_MAX 17                     // OpenTopoMap has nothing deeper; same as tiles.js

enum { CMD_HELLO = 1, CMD_VIEW = 2, CMD_RECENTRE = 3 };
enum { ST_OK = 0, ST_WARMING = 1, ST_NOFIX = 2, ST_NONET = 3, ST_TILE = 4,
       ST_HELLO = 5, ST_NOLOC = 6, ST_CONNECTING = 7 };

typedef struct {
  uint8_t *d;
  int16_t  w, h;
  uint8_t  scale;                    // view pixels per frame pixel: 1 or 2
  uint8_t  layer;
  uint32_t token;                    // which view this frame is of
  bool     valid;
} Frame;

static Window  *s_win;
static Layer   *s_layer_main;
// The arrow's four points are rewritten from the heading vector on every draw, so
// the path's own rotation and offset stay zero. Declared here, with everything else
// draw_north() touches, because C has no patience for a variable used earlier.
static GPoint    s_north_pts[4];
static GPathInfo NORTH_POINTS = { 4, s_north_pts };
static GPath   *s_north_path;

#define NBUF 3
static uint8_t *s_mem[NBUF];
static Frame    s_fr[NBUF];
// shown · receiving · the half-resolution underlay that covers the margins. The
// underlay is what stops a drag showing grey: the same bytes as a screen frame,
// spread over four times the ground.
static Frame   *s_cur, *s_rx, *s_over;
static int      s_over_dx, s_over_dy;  // underlay centre minus the shown frame's, in view px
static uint8_t  s_pal[16] = {         // map palette; replaced by the phone
  0xff, 0xc0, 0xd5, 0xea, 0xe5, 0xe4, 0xd4, 0xc4,
  0xd9, 0xee, 0xef, 0xc6, 0xf0, 0xf8, 0xfd, 0xfa
};

// view
static int  s_pan_x, s_pan_y;         // frame pixels the user has dragged
static int  s_req_x, s_req_y;         // the pan a pending request was made at
static int  s_zoom = 15, s_shift;
static bool s_follow;                 // lock: keep my position in the middle
static uint8_t s_seq;                 // request id; frames for older ones are dropped

// link
static uint32_t s_rx_need, s_rx_got;
static uint8_t  s_rx_seq;
static bool     s_rx_active, s_rx_underlay;
static int      s_mpp_cm = 0;
static int      s_status = ST_CONNECTING;
static int      s_inbox;              // what we managed to open, told to the phone

// marker
static int  s_mark_x, s_mark_y, s_mark_acc, s_mark_age;
static bool s_mark_valid, s_mark_warm;
// The dot and the scale that belong to a frame still arriving. Applied when it lands:
// shown early they would describe a view that is not on the screen yet.
static int  s_next_mx, s_next_my, s_next_mpp;
static bool s_next_mark;

// input
static uint64_t s_last_req_ms;
static int  s_touch_x0, s_touch_y0, s_pan_x0, s_pan_y0;
static bool s_dragging;
static int  s_vel_x, s_vel_y, s_last_tx, s_last_ty;
static AppTimer *s_redraw_timer, *s_zoom_timer, *s_inertia_timer;
static bool s_redraw_pending;

// compass. The heading is kept as a smoothed unit vector rather than an angle:
// averaging angles breaks across the 0/360 seam, averaging vectors does not.
static int32_t s_head_sin, s_head_cos, s_head_raw;
static int     s_decl_deg;            // degrees east of true north, from the phone
static bool    s_head_have;
static int     s_compass_status = -1;
static bool    s_north_green, s_cal_warned;

// toast
static char     s_toast[24];
static uint64_t s_toast_until, s_credit_until;
static bool     s_about, s_seen_map, s_touch_off, s_imperial;

static void request_view(bool quick);
static void schedule_redraw(void);

// ------------------------------------------------------------------ util ----
static uint64_t now_ms(void) {
  time_t s = 0;
  uint16_t ms = time_ms(&s, NULL);
  return (uint64_t)s * 1000 + ms;
}

static void expire_fire(void *ctx) { schedule_redraw(); }

static void toast(const char *s) {
  strncpy(s_toast, s, sizeof(s_toast) - 1);
  s_toast[sizeof(s_toast) - 1] = 0;
  s_toast_until = now_ms() + TOAST_MS;
  schedule_redraw();
  app_timer_register(TOAST_MS + 50, expire_fire, NULL);   // redraw once it is over
}

static int shift_down(int v, int sh) { return sh >= 0 ? (v >> sh) : (v << (-sh)); }
static int shift_up(int v, int sh)   { return sh >= 0 ? (v << sh) : (v >> (-sh)); }

// ------------------------------------------------------------------ blit ----
// One loop for everything: pan offset, half-resolution frames, integer zoom
// preview, and the grey void outside the frame. 1.8 ms measured; the display
// cannot keep up with it, which is the correct way round.
static void blit(GContext *ctx) {
  GBitmap *fb = graphics_capture_frame_buffer(ctx);
  if (!fb) return;
  Frame *f = s_cur, *u = s_over;
  const int cx = FW / 2, cy = FH / 2;
  const int sh = s_shift;
  const bool has_f = f->valid;
  const bool has_u = (u != NULL) && u->valid;

  for (int y = 0; y < FH; y++) {
    GBitmapDataRowInfo ri = gbitmap_get_data_row_info(fb, (uint16_t)y);
    uint8_t *d = ri.data + ri.min_x;
    int n = ri.max_x - ri.min_x + 1;

    int oy = shift_down(y - cy, sh) - s_pan_y;      // view offset from the centre

    const uint8_t *frow = NULL, *urow = NULL;
    if (has_f) {
      int fy = (f->h >> 1) + (f->scale == 2 ? (oy >> 1) : oy);
      if (fy >= 0 && fy < f->h) frow = f->d + fy * ((f->w + 1) >> 1);
    }
    if (has_u) {
      int uy = (u->h >> 1) + ((oy - s_over_dy) >> 1);
      if (uy >= 0 && uy < u->h) urow = u->d + uy * ((u->w + 1) >> 1);
    }
    if (!frow && !urow) { memset(d, VOID_COLOR, n); continue; }

    for (int x = 0; x < n; x++) {
      int ox = shift_down(x - cx, sh) - s_pan_x;
      int px = -1;
      if (frow) {
        int fx = (f->w >> 1) + (f->scale == 2 ? (ox >> 1) : ox);
        if (fx >= 0 && fx < f->w) px = (frow[fx >> 1] >> ((fx & 1) ? 0 : 4)) & 15;
      }
      if (px < 0 && urow) {                          // fall back to the underlay
        int ux = (u->w >> 1) + ((ox - s_over_dx) >> 1);
        if (ux >= 0 && ux < u->w) px = (urow[ux >> 1] >> ((ux & 1) ? 0 : 4)) & 15;
      }
      d[x] = (px < 0) ? VOID_COLOR : s_pal[px];
    }
  }
  graphics_release_frame_buffer(ctx, fb);
}

// Screen position of a point given in frame pixels from the frame centre.
static GPoint frame_to_screen(int fx, int fy) {
  return GPoint(FW / 2 + shift_up(fx + s_pan_x, s_shift),
                FH / 2 + shift_up(fy + s_pan_y, s_shift));
}

// ------------------------------------------------------------- furniture ----
static void draw_scale_bar(GContext *ctx) {
  if (s_mpp_cm <= 0) return;
  int mpp = shift_down(s_mpp_cm, s_shift);     // the preview changes the scale too
  if (mpp <= 0) mpp = 1;

  // Whichever the wearer chose for distances in the Pebble app. Both tables step by no
  // more than 2.5x, so some entry always fits the 28..92 px window below.
  static const int32_t CM_I[] = { 1524, 3048, 6096, 15240, 30480, 40234, 80467, 160934, 321869, 804672 };
  static const char   *LB_I[] = { "50ft", "100ft", "200ft", "500ft", "1000ft", "0.25mi", "0.5mi", "1mi", "2mi", "5mi" };
  static const int32_t CM_M[] = { 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000, 1000000 };
  static const char   *LB_M[] = { "10m", "20m", "50m", "100m", "200m", "500m", "1km", "2km", "5km", "10km" };
  const int32_t *cms = s_imperial ? CM_I : CM_M;
  const char   **lbl = s_imperial ? LB_I : LB_M;
  int pick = -1, px = 0;
  for (int i = 9; i >= 0; i--) {
    int w = (int)(cms[i] / mpp);
    if (w >= 28 && w <= 92) { pick = i; px = w; break; }
  }
  if (pick < 0) return;

  // White on a dark plate, like the bearing across from it: straight on the map the
  // label disappeared among roads and contours.
  int y = FH - 10, x = 6;
  int plate = (px > 40 ? px : 40) + 9;         // the longest label needs 40
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, GRect(2, FH - 34, plate, 31), 3, GCornersAll);
  graphics_context_set_stroke_color(ctx, GColorWhite);
  graphics_context_set_stroke_width(ctx, 1);
  graphics_draw_line(ctx, GPoint(x, y), GPoint(x + px, y));
  graphics_draw_line(ctx, GPoint(x, y - 3), GPoint(x, y + 3));
  graphics_draw_line(ctx, GPoint(x + px, y - 3), GPoint(x + px, y + 3));

  graphics_context_set_text_color(ctx, GColorWhite);
  graphics_draw_text(ctx, lbl[pick], fonts_get_system_font(FONT_KEY_GOTHIC_14),
                     GRect(x, FH - 35, plate - 5, 16), GTextOverflowModeFill,
                     GTextAlignmentLeft, NULL);
}

static void draw_marker(GContext *ctx) {
  if (!s_mark_valid) return;
  GPoint p = frame_to_screen(s_mark_x, s_mark_y);
  bool fresh = s_mark_warm && s_mark_age < DOT_STALE_S;

  if (p.x >= 0 && p.x < FW && p.y >= 0 && p.y < FH) {
    int mpp = shift_down(s_mpp_cm, s_shift);
    if (mpp < 1) mpp = 1;                        // zoomed-in preview can floor it to 0
    if (s_mark_acc > 30 && s_mpp_cm > 0) {       // accuracy circle, when it matters
      int r = (int)((int32_t)s_mark_acc * 100 / mpp);
      if (r > 4 && r < 120) {
        graphics_context_set_stroke_color(ctx, GColorCobaltBlue);
        graphics_draw_circle(ctx, p, r);
      }
    }
    graphics_context_set_fill_color(ctx, GColorWhite);
    graphics_fill_circle(ctx, p, 6);
    graphics_context_set_fill_color(ctx, fresh ? GColorCobaltBlue : GColorLightGray);
    graphics_fill_circle(ctx, p, 4);
    return;
  }
  // Off screen: a dot on the edge in the direction of the fix, so "where am I"
  // is answerable without recentring. Round, unlike the north arrow.
  int ex = p.x < 6 ? 6 : (p.x > FW - 7 ? FW - 7 : p.x);
  int ey = p.y < 6 ? 6 : (p.y > FH - 7 ? FH - 7 : p.y);
  graphics_context_set_fill_color(ctx, GColorWhite);
  graphics_fill_circle(ctx, GPoint(ex, ey), 6);
  graphics_context_set_fill_color(ctx, fresh ? GColorCobaltBlue : GColorLightGray);
  graphics_fill_circle(ctx, GPoint(ex, ey), 4);
}

// The map is north-up, so this answers "how do I hold my wrist for the map to
// match the ground". magnetic_heading IS the screen bearing of north, clockwise
// from up — the firmware measures counter-clockwise from north, which is the
// same number read the other way, so there is nothing to convert.
static void draw_north(GContext *ctx) {
  if (s_compass_status < 0 || !s_head_have) return;
  // sin_lookup/cos_lookup of magnetic_heading give the direction of north ON THE
  // SCREEN: the firmware measures counter-clockwise from north, which is the same
  // number read the other way round, and the SDK's own compass example rotates its
  // north needle by magnetic_heading unchanged. So this vector IS north.
  int sn = s_head_sin, cs = s_head_cos;

  // The angle between the arrow and screen-up is the heading itself, so its cosine
  // is s_head_cos - no arctangent needed anywhere. cos 10 deg = 0.985, cos 15 = 0.966.
  s_north_green = s_north_green ? (cs > (TRIG_MAX_RATIO * 966) / 1000)
                                : (cs > (TRIG_MAX_RATIO * 985) / 1000);

  // The arrow rides an ELLIPSE inscribed in the screen, not the rectangle border.
  // On the border the angle-to-position mapping is wildly non-uniform - the tip
  // races across a corner and crawls along a side - which reads as a needle that
  // jumps and then sticks while the heading turns perfectly smoothly.
  int tipx = FW / 2 + (sn * (FW / 2 - 14)) / TRIG_MAX_RATIO;
  int tipy = FH / 2 - (cs * (FH / 2 - 14)) / TRIG_MAX_RATIO;

  // Build the head from the same vector rather than rotating a path by an angle
  // recovered with atan2: one convention instead of two that have to agree.
  int ux = sn, uy = -cs;                     // along the arrow, toward north
  int vx = cs, vy = sn;                      // across it
  s_north_pts[0] = GPoint(tipx + (ux * 6) / TRIG_MAX_RATIO,
                          tipy + (uy * 6) / TRIG_MAX_RATIO);
  s_north_pts[1] = GPoint(tipx + (ux * -7 + vx * 6) / TRIG_MAX_RATIO,
                          tipy + (uy * -7 + vy * 6) / TRIG_MAX_RATIO);
  s_north_pts[2] = GPoint(tipx + (ux * -3) / TRIG_MAX_RATIO,
                          tipy + (uy * -3) / TRIG_MAX_RATIO);
  s_north_pts[3] = GPoint(tipx + (ux * -7 - vx * 6) / TRIG_MAX_RATIO,
                          tipy + (uy * -7 - vy * 6) / TRIG_MAX_RATIO);

  bool invalid = (s_compass_status == CompassStatusDataInvalid);
  graphics_context_set_fill_color(ctx, invalid ? GColorDarkGray
                                  : (s_north_green ? GColorGreen : GColorWhite));
  gpath_draw_filled(ctx, s_north_path);
  graphics_context_set_stroke_color(ctx, GColorBlack);
  gpath_draw_outline(ctx, s_north_path);

  // The number a compass app would show: where the watch's 12 o'clock points,
  // clockwise from magnetic north. Printed so it can be checked against one.
  char b[12];
  int deg = (int)TRIGANGLE_TO_DEG(TRIG_MAX_ANGLE - s_head_raw) % 360;
  if (deg < 0) deg += 360;
  snprintf(b, sizeof(b), "%d%s", deg,
           invalid ? " !" : (s_compass_status == CompassStatusCalibrated ? "" : " ~"));
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, GRect(FW - 54, FH - 34, 50, 16), 3, GCornersLeft);
  graphics_context_set_text_color(ctx, GColorWhite);
  graphics_draw_text(ctx, b, fonts_get_system_font(FONT_KEY_GOTHIC_14),
                     GRect(FW - 52, FH - 35, 46, 16), GTextOverflowModeFill,
                     GTextAlignmentRight, NULL);
}

static void draw_hud(GContext *ctx) {
  char buf[16];

  // zoom, top right
  snprintf(buf, sizeof(buf), "z%d", s_zoom);
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, GRect(FW - 34, 0, 34, 18), 3, GCornerBottomLeft);
  graphics_context_set_text_color(ctx, GColorWhite);
  graphics_draw_text(ctx, buf, fonts_get_system_font(FONT_KEY_GOTHIC_14),
                     GRect(FW - 32, -1, 32, 18), GTextOverflowModeFill,
                     GTextAlignmentLeft, NULL);

  if (s_follow) {                    // lock armed: a ring beside the zoom label
    graphics_context_set_stroke_color(ctx, GColorWhite);
    graphics_context_set_stroke_width(ctx, 2);
    graphics_draw_circle(ctx, GPoint(FW - 42, 9), 4);
    graphics_context_set_stroke_width(ctx, 1);
  }

  // status dot, top left: green when all is well, yellow while locating, red when
  // something is wrong - and then the reason is spelled out beside it. Silence from
  // the phone is not a fault: it has nothing to say while you stand still.
  bool linked = connection_service_peek_pebble_app_connection();
  GColor dot = GColorGreen;
  const char *why = NULL;
  if (!linked)                      { dot = GColorRed;    why = "NO PHONE"; }
  else if (s_status == ST_NONET)    { dot = GColorRed;    why = "NO INTERNET"; }
  else if (s_status == ST_TILE)     { dot = GColorRed;    why = "MAP PARTS MISSING"; }
  else if (s_status == ST_NOLOC)    { dot = GColorRed;    why = "NO LOCATION"; }
  else if (s_status != ST_OK)       { dot = GColorYellow; why = "LOCATING"; }
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_circle(ctx, GPoint(9, 9), 7);
  graphics_context_set_fill_color(ctx, dot);
  graphics_fill_circle(ctx, GPoint(9, 9), 4);

  if (s_toast[0] && now_ms() < s_toast_until) why = s_toast;
  if (why) {
    graphics_context_set_fill_color(ctx, GColorBlack);
    graphics_fill_rect(ctx, GRect(20, 0, FW - 72, 20), 3, GCornersBottom);
    graphics_context_set_text_color(ctx, GColorWhite);
    graphics_draw_text(ctx, why, fonts_get_system_font(FONT_KEY_GOTHIC_14),
                       GRect(21, -1, FW - 74, 20), GTextOverflowModeFill,
                       GTextAlignmentCenter, NULL);
  }

  if (now_ms() < s_credit_until) {   // the first seconds of the map carry its licence
    graphics_context_set_fill_color(ctx, GColorBlack);
    graphics_fill_rect(ctx, GRect(0, FH - 34, FW, 34), 0, GCornerNone);
    graphics_context_set_text_color(ctx, GColorWhite);
    graphics_draw_text(ctx, "Map data: OpenStreetMap, SRTM\nStyle: OpenTopoMap (CC-BY-SA)",
                       fonts_get_system_font(FONT_KEY_GOTHIC_14),
                       GRect(2, FH - 35, FW - 4, 34), GTextOverflowModeWordWrap,
                       GTextAlignmentCenter, NULL);
  }
}

// What a stranger sees first: what is being waited for, what the buttons do, and whose
// map it is. Also the About screen, on a long press of UP.
static void draw_start(GContext *ctx) {
  graphics_context_set_fill_color(ctx, GColorWhite);
  graphics_fill_rect(ctx, GRect(0, 0, FW, FH), 0, GCornerNone);
  graphics_context_set_fill_color(ctx, GColorDarkGreen);
  graphics_fill_rect(ctx, GRect(0, 0, FW, 34), 0, GCornerNone);
  graphics_context_set_text_color(ctx, GColorWhite);
  graphics_draw_text(ctx, APP_NAME, fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD),
                     GRect(6, 0, 150, 30), GTextOverflowModeFill, GTextAlignmentLeft, NULL);
  graphics_draw_text(ctx, APP_VERSION, fonts_get_system_font(FONT_KEY_GOTHIC_18),
                     GRect(156, 6, 38, 24), GTextOverflowModeFill, GTextAlignmentRight, NULL);

  const char *st = "Loading the map...";
  bool bad = false;
  if (s_about)                       st = s_touch_off ? "Touch is off in Settings" : "How to use it";
  else if (!connection_service_peek_pebble_app_connection())
                                     { st = "Phone is not connected"; bad = true; }
  else if (s_status == ST_CONNECTING) st = "Waiting for the phone...";
  else if (s_status == ST_NOFIX || s_status == ST_WARMING)
                                      st = "Finding where you are...";
  else if (s_status == ST_NOLOC)     { st = "No location. Allow it for the Pebble app"; bad = true; }
  else if (s_status == ST_NONET)     { st = "No internet, retrying"; bad = true; }
  else if (s_status == ST_TILE)      { st = "Map server is not answering"; bad = true; }
  graphics_context_set_text_color(ctx, bad ? GColorRed : GColorDarkGreen);
  graphics_draw_text(ctx, st, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
                     GRect(6, 36, FW - 12, 42), GTextOverflowModeWordWrap,
                     GTextAlignmentCenter, NULL);

  graphics_context_set_text_color(ctx, GColorBlack);
  graphics_draw_text(ctx, "Drag: move the map\nUP / DOWN: zoom out / in\n"
                     "SELECT: centre on me\nHold SELECT: follow me\nHold UP: this screen",
                     fonts_get_system_font(FONT_KEY_GOTHIC_18),
                     GRect(8, 78, FW - 16, 104), GTextOverflowModeWordWrap,
                     GTextAlignmentLeft, NULL);
  graphics_draw_text(ctx, "Map data: OpenStreetMap contributors (ODbL), SRTM. "
                     "Style: OpenTopoMap (CC-BY-SA)",
                     fonts_get_system_font(FONT_KEY_GOTHIC_14),
                     GRect(4, 182, FW - 8, 46), GTextOverflowModeWordWrap,
                     GTextAlignmentCenter, NULL);
}

static void update_proc(Layer *layer, GContext *ctx) {
  if (s_about || !s_cur->valid) { draw_start(ctx); return; }
  blit(ctx);
  draw_marker(ctx);
  draw_north(ctx);
  draw_scale_bar(ctx);
  draw_hud(ctx);
}

// --------------------------------------------------------------- redraws ----
static void redraw_fire(void *ctx) {
  s_redraw_timer = NULL;
  s_redraw_pending = false;
  layer_mark_dirty(s_layer_main);
}

// Touch fires at up to 73/s and the display tops out at 25 fps, so every request
// to redraw goes through one 40 ms timer instead of straight to the layer.
static void schedule_redraw(void) {
  if (s_redraw_pending) return;
  s_redraw_pending = true;
  s_redraw_timer = app_timer_register(REDRAW_MS, redraw_fire, NULL);
}

// ------------------------------------------------------------- messaging ----
// Everything the phone needs to know about this side. Sent at launch and whenever the
// phone asks, because its code may start later than ours or restart under us.
static void send_hello(void) {
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) return;   // it will ask again
  int v;
  v = CMD_HELLO;  dict_write_int(it, MESSAGE_KEY_CMD, &v, sizeof(int), true);
  v = s_inbox;    dict_write_int(it, MESSAGE_KEY_W_INBOX, &v, sizeof(int), true);
  v = s_zoom;     dict_write_int(it, MESSAGE_KEY_V_ZOOM, &v, sizeof(int), true);
  v = s_seq;      dict_write_int(it, MESSAGE_KEY_V_SEQ, &v, sizeof(int), true);
  app_message_outbox_send();
}

static void send_view(int cmd, bool quick) {
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) return;
  int v;
  v = cmd;        dict_write_int(it, MESSAGE_KEY_CMD, &v, sizeof(int), true);
  v = -s_pan_x;   dict_write_int(it, MESSAGE_KEY_V_DX, &v, sizeof(int), true);
  v = -s_pan_y;   dict_write_int(it, MESSAGE_KEY_V_DY, &v, sizeof(int), true);
  v = s_zoom;     dict_write_int(it, MESSAGE_KEY_V_ZOOM, &v, sizeof(int), true);
  v = 0;          dict_write_int(it, MESSAGE_KEY_V_LAYER, &v, sizeof(int), true);
  v = s_seq;      dict_write_int(it, MESSAGE_KEY_V_SEQ, &v, sizeof(int), true);
  v = quick ? 1 : 0;
  dict_write_int(it, MESSAGE_KEY_V_QUICK, &v, sizeof(int), true);
  // Which frame the pan above is measured from. Without it the phone applies each
  // delta to wherever it last wandered, and two mid-drag requests compound.
  v = (int)(s_cur->valid ? s_cur->token : 0);
  dict_write_int(it, MESSAGE_KEY_F_TOKEN, &v, sizeof(int), true);
  app_message_outbox_send();
  s_last_req_ms = now_ms();
}

static void request_view(bool quick) {
  s_rx_active = false;              // a frame for the old request must not land on the new pan
  s_seq = (uint8_t)(s_seq + 1);
  s_req_x = s_pan_x;
  s_req_y = s_pan_y;
  send_view(CMD_VIEW, quick);
}

static void request_recentre(void) {
  s_rx_active = false;              // a frame for the old request must not land on the new pan
  s_seq = (uint8_t)(s_seq + 1);
  s_req_x = s_pan_x;
  s_req_y = s_pan_y;
  send_view(CMD_RECENTRE, false);
}

// A finished frame becomes the shown one and the buffer it replaces is recycled.
static void commit_frame(bool underlay) {
  Frame *done = s_rx;
  done->valid = true;

  if (underlay) {
    if (!s_over) { done->valid = false; return; }
    Frame *old = s_over;
    s_over = done;
    s_rx = old;
    s_rx->valid = false;
    s_over_dx = -s_req_x;             // centred on whatever the request asked for
    s_over_dy = -s_req_y;
    schedule_redraw();
    return;
  }

  s_rx = s_cur;
  s_rx->valid = false;
  s_cur = done;

  s_over_dx += s_req_x;               // the shown centre moved, the underlay did not
  s_over_dy += s_req_y;
  s_pan_x -= s_req_x;                 // the phone recentred by exactly this much
  s_pan_y -= s_req_y;
  if (s_dragging) {                   // a frame can now land mid-drag: move the
    s_pan_x0 -= s_req_x;              // finger's origin with it, or the next touch
    s_pan_y0 -= s_req_y;              // event would undo the recentring
  }
  s_req_x = s_req_y = 0;
  s_shift = 0;
  s_mpp_cm = s_next_mpp;
  if (s_next_mark) { s_mark_x = s_next_mx; s_mark_y = s_next_my; s_mark_valid = true; }
  if (!s_seen_map) {
    s_seen_map = true;
    s_credit_until = now_ms() + CREDIT_MS;
    app_timer_register(CREDIT_MS + 50, expire_fire, NULL);
    if (s_touch_off) toast("TOUCH IS OFF");
  }
  schedule_redraw();
}

static void inbox_received(DictionaryIterator *it, void *ctx) {
  Tuple *t;

  if ((t = dict_find(it, MESSAGE_KEY_STATUS))) {
    int st = (int)t->value->int32;
    if (st == ST_HELLO) { send_hello(); return; }
    s_status = st;
  }
  if ((t = dict_find(it, MESSAGE_KEY_PALETTE)) && t->type == TUPLE_BYTE_ARRAY &&
      t->length >= 16) {
    memcpy(s_pal, t->value->data, 16);
  }
  if ((t = dict_find(it, MESSAGE_KEY_DECL))) s_decl_deg = (int)t->value->int32;

  bool header = false;                 // this message opens a new sharp frame
  if ((t = dict_find(it, MESSAGE_KEY_F_META)) && t->type == TUPLE_BYTE_ARRAY &&
      t->length >= 8) {
    Tuple *sq = dict_find(it, MESSAGE_KEY_F_SEQ);
    uint8_t seq = sq ? (uint8_t)sq->value->int32 : 0;
    const uint8_t *m = t->value->data;
    int w = m[0] | (m[1] << 8), h = m[2] | (m[3] << 8);
    int rowb = (w + 1) >> 1;
    if (seq != s_seq || !s_rx || w <= 0 || h <= 0 ||
        (uint32_t)(rowb * h) > (uint32_t)(FW / 2 * FH)) {
      s_rx_active = false;             // a frame nobody is waiting for any more,
      return;                          // and its dot belongs to a view nobody has
    }
    s_rx->w = w; s_rx->h = h;
    s_rx->scale = m[5] ? m[5] : 1;
    s_rx->layer = m[6];
    s_rx_underlay = (m[7] & 1) != 0;
    s_rx->valid = false;
    Tuple *tk = dict_find(it, MESSAGE_KEY_F_TOKEN);
    s_rx->token = tk ? (uint32_t)tk->value->int32 : 0;
    s_rx_need = (uint32_t)rowb * h;
    s_rx_got = 0;
    s_rx_seq = seq;
    s_rx_active = true;
    header = !s_rx_underlay;
    if (header) {
      Tuple *mp = dict_find(it, MESSAGE_KEY_MPP_CM);
      s_next_mpp = mp ? (int)mp->value->int32 : s_mpp_cm;
      s_next_mark = false;
    }
  }

  if ((t = dict_find(it, MESSAGE_KEY_MARK))) {
    uint32_t v = (uint32_t)t->value->int32;
    int mx = (int)((v >> 16) & 0x7ff) - 1024, my = (int)(v & 0x7ff) - 1024;
    if (header) { s_next_mx = mx; s_next_my = my; s_next_mark = true; }
    else        { s_mark_x = mx; s_mark_y = my; s_mark_valid = true; }
  }
  if ((t = dict_find(it, MESSAGE_KEY_MARK_Q))) {
    uint32_t q = (uint32_t)t->value->int32;
    s_mark_acc  = (int)(q & 0x7fff);
    s_mark_warm = (q & 0x8000) == 0;
    s_mark_age  = (int)((q >> 16) & 0x7fff);
  }
  if (s_follow && s_mark_valid && !s_dragging && !s_rx_active) {
    int dx = s_mark_x + s_pan_x, dy = s_mark_y + s_pan_y;   // dot, from screen centre
    if ((dx > FOLLOW_SLACK || dx < -FOLLOW_SLACK ||
         dy > FOLLOW_SLACK || dy < -FOLLOW_SLACK) &&
        (now_ms() - s_last_req_ms) >= FOLLOW_MS) {
      request_recentre();
    }
  }

  if ((t = dict_find(it, MESSAGE_KEY_F_DATA)) && t->type == TUPLE_BYTE_ARRAY) {
    Tuple *sq = dict_find(it, MESSAGE_KEY_F_SEQ);
    Tuple *of = dict_find(it, MESSAGE_KEY_F_OFF);
    uint8_t seq = sq ? (uint8_t)sq->value->int32 : 0;
    uint32_t off = of ? (uint32_t)of->value->int32 : 0;
    if (s_rx_active && seq == s_rx_seq && off + t->length <= s_rx_need) {
      memcpy(s_rx->d + off, t->value->data, t->length);
      s_rx_got += t->length;
      if (s_rx_got >= s_rx_need) { s_rx_active = false; commit_frame(s_rx_underlay); }
    }
    return;                            // never redraw per chunk
  }
  schedule_redraw();
}

// ------------------------------------------------------------------ touch ----
static void inertia_fire(void *ctx) {
  s_inertia_timer = NULL;
  if (s_dragging) return;
  s_pan_x += shift_down(s_vel_x, s_shift);
  s_pan_y += shift_down(s_vel_y, s_shift);
  s_vel_x = s_vel_x * 3 / 4;
  s_vel_y = s_vel_y * 3 / 4;
  schedule_redraw();
  if (s_vel_x > 1 || s_vel_x < -1 || s_vel_y > 1 || s_vel_y < -1) {
    s_inertia_timer = app_timer_register(INERTIA_MS, inertia_fire, NULL);
  } else {
    request_view(false);
  }
}

#if defined(PBL_TOUCH)
static void touch_handler(const TouchEvent *e, void *ctx) {
  if (s_about || !s_cur->valid) {      // nothing to drag; a tap closes About
    if (s_about && e->type == TouchEvent_Liftoff) { s_about = false; schedule_redraw(); }
    s_dragging = false;
    return;
  }
  switch (e->type) {
    case TouchEvent_Touchdown:
      if (s_inertia_timer) { app_timer_cancel(s_inertia_timer); s_inertia_timer = NULL; }
      s_dragging = true;
      s_touch_x0 = e->x; s_touch_y0 = e->y;
      s_pan_x0 = s_pan_x; s_pan_y0 = s_pan_y;
      s_last_tx = e->x; s_last_ty = e->y;
      s_vel_x = s_vel_y = 0;
      break;

    case TouchEvent_PositionUpdate: {
      if (!s_dragging) break;
      if (s_follow && (e->x - s_touch_x0 > 6 || s_touch_x0 - e->x > 6 ||
                       e->y - s_touch_y0 > 6 || s_touch_y0 - e->y > 6)) {
        s_follow = false;                // taking hold of the map releases the lock
        toast("FOLLOW OFF");
      }
      s_pan_x = s_pan_x0 + shift_down(e->x - s_touch_x0, s_shift);
      s_pan_y = s_pan_y0 + shift_down(e->y - s_touch_y0, s_shift);
      s_vel_x = e->x - s_last_tx;
      s_vel_y = e->y - s_last_ty;
      s_last_tx = e->x; s_last_ty = e->y;
      schedule_redraw();
      int dx = s_pan_x - s_req_x, dy = s_pan_y - s_req_y;
      bool far = (dx > PAN_REFRESH || dx < -PAN_REFRESH ||
                  dy > PAN_REFRESH || dy < -PAN_REFRESH);
      // Asking faster than the link can answer means every frame is abandoned
      // half-sent and nothing ever lands.
      if (far && (now_ms() - s_last_req_ms) >= MID_DRAG_MS) request_view(true);
      break;
    }

    case TouchEvent_Liftoff:
      if (!s_dragging) break;
      s_dragging = false;
      if (s_vel_x > 2 || s_vel_x < -2 || s_vel_y > 2 || s_vel_y < -2) {
        s_vel_x *= 2; s_vel_y *= 2;
        s_inertia_timer = app_timer_register(INERTIA_MS, inertia_fire, NULL);
      } else {
        request_view(false);
      }
      break;
    default: break;
  }
}
#endif

// ---------------------------------------------------------------- buttons ----
static void zoom_fire(void *ctx) {
  s_zoom_timer = NULL;
  if (s_over) s_over->valid = false;   // one may have landed while we waited
  request_view(false);
}

// True when the press was spent on closing About, or there is no map to act on yet.
static bool press_taken(void) {
  if (s_about) { s_about = false; schedule_redraw(); return true; }
  return !s_cur->valid;
}

static void zoom_by(int d) {
  if (press_taken()) return;
  int z = s_zoom + d;
  if (z < Z_MIN || z > Z_MAX) { toast(d > 0 ? "CLOSEST" : "FARTHEST"); return; }
  s_zoom = z;
  s_shift += d;
  if (s_over) s_over->valid = false;   // wrong zoom now
  if (s_shift > MAX_SHIFT) s_shift = MAX_SHIFT;
  if (s_shift < -MAX_SHIFT) s_shift = -MAX_SHIFT;
  schedule_redraw();
  if (s_zoom_timer) app_timer_cancel(s_zoom_timer);
  s_zoom_timer = app_timer_register(ZOOM_DEBOUNCE_MS, zoom_fire, NULL);
}

static void up_click(ClickRecognizerRef r, void *ctx)   { zoom_by(-1); }
static void down_click(ClickRecognizerRef r, void *ctx) { zoom_by(+1); }

static void up_long(ClickRecognizerRef r, void *ctx) {
  s_about = !s_about;
  schedule_redraw();
}

static void select_click(ClickRecognizerRef r, void *ctx) {
  if (press_taken()) return;
  if (!s_mark_valid) { toast("LOCATING"); return; }
  toast("CENTRED");
  request_recentre();
}

// Lock: the phone keeps sending the dot's position, and the watch asks for a new
// centre whenever it drifts out of the middle. Dragging turns it off - taking hold
// of the map is a clear enough statement of intent.
static void select_long(ClickRecognizerRef r, void *ctx) {
  if (press_taken()) return;
  if (!s_mark_valid) { toast("LOCATING"); return; }
  s_follow = !s_follow;
  toast(s_follow ? "FOLLOWING YOU" : "FOLLOW OFF");
  if (s_follow) request_recentre();
  schedule_redraw();
}

static void click_config(void *ctx) {
  window_single_click_subscribe(BUTTON_ID_UP, up_click);
  window_single_click_subscribe(BUTTON_ID_DOWN, down_click);
  window_single_click_subscribe(BUTTON_ID_SELECT, select_click);
  window_long_click_subscribe(BUTTON_ID_SELECT, 500, select_long, NULL);
  window_long_click_subscribe(BUTTON_ID_UP, 500, up_long, NULL);
}

// ---------------------------------------------------------------- compass ----
static void compass_handler(CompassHeadingData h) {
  // An uncalibrated magnetometer reports a heading that looks perfectly plausible
  // and is simply wrong, so say so once rather than let the arrow lie quietly.
  if (h.compass_status == CompassStatusDataInvalid && !s_cal_warned && s_seen_map) {
    s_cal_warned = true;
    toast("WAVE TO CALIBRATE");
  }
  if (h.compass_status == CompassStatusCalibrated) s_cal_warned = false;
  s_compass_status = h.compass_status;
  // The map is drawn TRUE-north-up and the sensor points at magnetic north, so the
  // declination the phone sent turns one into the other. Applied here, once, so
  // everything downstream - the arrow, the green window, the printed bearing - is
  // in the same frame of reference as the map.
  s_head_raw = h.magnetic_heading - DEG_TO_TRIGANGLE(s_decl_deg);
  int32_t ns = sin_lookup(s_head_raw), nc = cos_lookup(s_head_raw);
  if (!s_head_have) {
    s_head_sin = ns; s_head_cos = nc; s_head_have = true;
  } else {
    // Snap on a real turn, glide on small changes. Smoothing alone lags a flick of
    // the wrist; no smoothing at all shivers on sensor noise.
    int32_t dot = (int32_t)((((int64_t)s_head_sin * ns) + ((int64_t)s_head_cos * nc)) >> 16);
    if (dot < (TRIG_MAX_RATIO * 7) / 10) {          // more than ~45 degrees
      s_head_sin = ns; s_head_cos = nc;
    } else {
      s_head_sin += (ns - s_head_sin) / 2;
      s_head_cos += (nc - s_head_cos) / 2;
    }
  }
  schedule_redraw();
}

// ------------------------------------------------------------------ setup ----
static void link_changed(bool connected) { schedule_redraw(); }

static void win_load(Window *w) {
  Layer *root = window_get_root_layer(w);
  s_layer_main = layer_create(layer_get_bounds(root));
  layer_set_update_proc(s_layer_main, update_proc);
  layer_add_child(root, s_layer_main);

  s_north_path = gpath_create(&NORTH_POINTS);
  s_north_path->points = s_north_pts;        // draw straight from our own array

#if defined(PBL_TOUCH)
  window_set_touch_bridge_disabled(w, true);
  if (touch_service_is_enabled()) touch_service_subscribe(touch_handler, NULL);
  else s_touch_off = true;           // said once the map is up, and in About
#endif
#if defined(PBL_HEALTH)
  s_imperial = health_service_get_measurement_system_for_display(
                   HealthMetricWalkedDistanceMeters) == MeasurementSystemImperial;
#endif
  connection_service_subscribe((ConnectionHandlers) {
    .pebble_app_connection_handler = link_changed });
  compass_service_set_heading_filter(TRIG_MAX_ANGLE / 360);   // 1 degree: more
                                                             // events to smooth
  compass_service_subscribe(compass_handler);
}

static void win_unload(Window *w) {
#if defined(PBL_TOUCH)
  touch_service_unsubscribe();
#endif
  compass_service_unsubscribe();
  connection_service_unsubscribe();
  gpath_destroy(s_north_path);
  layer_destroy(s_layer_main);
}

static void init(void) {
  int n = 0;
  for (int i = 0; i < NBUF; i++) {
    s_mem[i] = malloc(FW / 2 * FH);        // 22800: a full 4bpp frame
    if (!s_mem[i]) break;
    s_fr[i].d = s_mem[i];
    s_fr[i].w = FW; s_fr[i].h = FH; s_fr[i].scale = 1; s_fr[i].valid = false;
    n++;
  }
  // Priority order, because malloc has the vote: shown, receiving, underlay.
  s_cur  = &s_fr[0];
  s_rx   = (n > 1) ? &s_fr[1] : &s_fr[0];
  s_over = (n > 2) ? &s_fr[2] : NULL;

  app_message_register_inbox_received(inbox_received);
  uint32_t want[4] = { 8192, 4096, 2048, 1024 };
  for (int i = 0; i < 4; i++) {
    if (want[i] > app_message_inbox_size_maximum()) continue;
    if (app_message_open(want[i], 128) == APP_MSG_OK) { s_inbox = (int)want[i]; break; }
  }

  s_win = window_create();
  window_set_background_color(s_win, GColorBlack);
  window_set_click_config_provider(s_win, click_config);
  window_set_window_handlers(s_win, (WindowHandlers) { .load = win_load, .unload = win_unload });
  window_stack_push(s_win, true);

  send_hello();
  APP_LOG(APP_LOG_LEVEL_INFO, APP_NAME " %s: %d frame buffers, inbox %d, heap %d",
          APP_VERSION, n, s_inbox, (int)heap_bytes_free());
}

static void deinit(void) {
  if (s_redraw_timer) app_timer_cancel(s_redraw_timer);
  if (s_zoom_timer) app_timer_cancel(s_zoom_timer);
  if (s_inertia_timer) app_timer_cancel(s_inertia_timer);
  window_destroy(s_win);
  for (int i = 0; i < NBUF; i++) free(s_mem[i]);
}

int main(void) {
  init();
  app_event_loop();
  deinit();
}
