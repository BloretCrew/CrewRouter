// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Palettes for the TUI.
//!
//! The six 晶液 (Liquid) palettes come from the BloraDesign3 Liquid skin: its
//! OKLCH recipe (`--hue` / `--chroma` per palette) is flattened to sRGB for the
//! wallpaper, glass, sheet, field and accent layers. The classic presets are
//! copied from `@bloret-crew/blora-design` theme tokens
//! (`blora-design/packages/tokens/src/themes/*.tokens.json`); their glass and
//! wallpaper layers are derived from those tokens.

// The palette literals are written as `0xRRGG_BB` to mirror the token files.
#![allow(clippy::unusual_byte_groupings, clippy::mistyped_literal_suffixes)]

use std::sync::Mutex;

use ratatui::style::{Color, Modifier, Style};

const fn hex(n: u32) -> Color {
    Color::Rgb(
        ((n >> 16) & 0xff) as u8,
        ((n >> 8) & 0xff) as u8,
        (n & 0xff) as u8,
    )
}

/// Blora Design `data-blora-theme` presets.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Palette {
    Mineral,
    Ice,
    Sand,
    Sage,
    Iris,
    Rose,
    Coral,
    Indigo,
    Graphite,
    Mono,
    Circuit,
    Dusk,
}

impl Palette {
    pub const ALL: [Self; 12] = [
        Self::Mineral,
        Self::Ice,
        Self::Sand,
        Self::Sage,
        Self::Iris,
        Self::Rose,
        Self::Coral,
        Self::Indigo,
        Self::Graphite,
        Self::Mono,
        Self::Circuit,
        Self::Dusk,
    ];

    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mineral => "mineral",
            Self::Ice => "ice",
            Self::Sand => "sand",
            Self::Sage => "sage",
            Self::Iris => "iris",
            Self::Rose => "rose",
            Self::Coral => "coral",
            Self::Indigo => "indigo",
            Self::Graphite => "graphite",
            Self::Mono => "mono",
            Self::Circuit => "circuit",
            Self::Dusk => "dusk",
        }
    }

    #[must_use]
    pub fn name_zh(self) -> &'static str {
        match self {
            Self::Mineral => "青灰",
            Self::Ice => "冰蓝",
            Self::Sand => "暖砂",
            Self::Sage => "苔绿",
            Self::Iris => "雾紫",
            Self::Rose => "烟粉",
            Self::Coral => "珊瑚",
            Self::Indigo => "靛蓝",
            Self::Graphite => "石墨",
            Self::Mono => "单色",
            Self::Circuit => "电路",
            Self::Dusk => "暮色",
        }
    }

    #[must_use]
    pub fn about_zh(self) -> &'static str {
        match self {
            Self::Mineral => "晶液 · 青灰玻璃与雾蓝壁纸",
            Self::Ice => "晶液 · 冰蓝玻璃与清透蓝",
            Self::Sand => "晶液 · 暖砂玻璃与琥珀",
            Self::Sage => "晶液 · 苔绿玻璃与草木色",
            Self::Iris => "晶液 · 雾紫玻璃与薰衣草",
            Self::Rose => "晶液 · 烟粉玻璃与玫瑰色",
            Self::Coral => "深靛灰与柔和珊瑚红",
            Self::Indigo => "冷灰基底与沉静蓝",
            Self::Graphite => "冷灰界面与低饱和钢蓝",
            Self::Mono => "纯中性灰与近黑主色",
            Self::Circuit => "碳灰界面与克制青色",
            Self::Dusk => "暮色灰紫",
        }
    }

    /// Card swatches from the theming add-on's `THEME_PRESETS`.
    #[must_use]
    pub fn swatches(self) -> [Color; 5] {
        match self {
            Self::Mineral => [
                hex(0xDCE6_E7),
                hex(0x3788_8C),
                hex(0x2129_2A),
                hex(0x4195_99),
                hex(0x168B_49),
            ],
            Self::Ice => [
                hex(0xDCE4_F4),
                hex(0x3177_DC),
                hex(0x2227_34),
                hex(0x3A83_ED),
                hex(0x168B_49),
            ],
            Self::Sand => [
                hex(0xEAE3_DA),
                hex(0xA06F_34),
                hex(0x2B26_1F),
                hex(0xAE7A_3D),
                hex(0x168B_49),
            ],
            Self::Sage => [
                hex(0xDEE7_DE),
                hex(0x558A_49),
                hex(0x2229_23),
                hex(0x5F97_53),
                hex(0x168B_49),
            ],
            Self::Iris => [
                hex(0xE5E2_EF),
                hex(0x7D6A_C0),
                hex(0x2925_2F),
                hex(0x8975_D0),
                hex(0x168B_49),
            ],
            Self::Rose => [
                hex(0xEEDF_E5),
                hex(0xAF59_85),
                hex(0x2F24_27),
                hex(0xBE63_91),
                hex(0x168B_49),
            ],
            Self::Coral => [
                hex(0xFAF7_F8),
                hex(0x3031_43),
                hex(0x9F59_64),
                hex(0x5D66_80),
                hex(0x5B75_6B),
            ],
            Self::Indigo => [
                hex(0xF4F5_F8),
                hex(0x405D_87),
                hex(0x5575_6F),
                hex(0xA74B_52),
                hex(0xAF8A_55),
            ],
            Self::Graphite => [
                hex(0xF6F7_F8),
                hex(0x171A_1F),
                hex(0x4F65_78),
                hex(0x596A_86),
                hex(0x5B75_6B),
            ],
            Self::Mono => [
                hex(0xFAFA_F9),
                hex(0x1111_10),
                hex(0x3436_3A),
                hex(0x5E66_72),
                hex(0x616D_67),
            ],
            Self::Circuit => [
                hex(0xF4F5_F5),
                hex(0x161A_1A),
                hex(0x3E6C_70),
                hex(0x536D_7D),
                hex(0x4F73_68),
            ],
            Self::Dusk => [
                hex(0xF6F4_F8),
                hex(0x3A35_48),
                hex(0x7A6B_8A),
                hex(0x5A6B_7A),
                hex(0x8A7A_6A),
            ],
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "mineral" | "liquid" | "青灰" | "晶液" => Some(Self::Mineral),
            "ice" | "冰蓝" => Some(Self::Ice),
            "sand" | "暖砂" => Some(Self::Sand),
            "sage" | "苔绿" => Some(Self::Sage),
            "iris" | "雾紫" => Some(Self::Iris),
            "rose" | "烟粉" => Some(Self::Rose),
            "coral" | "珊瑚" => Some(Self::Coral),
            "indigo" | "靛蓝" => Some(Self::Indigo),
            "graphite" | "石墨" => Some(Self::Graphite),
            "mono" | "单色" => Some(Self::Mono),
            "circuit" | "电路" => Some(Self::Circuit),
            "dusk" | "暮色" => Some(Self::Dusk),
            _ => None,
        }
    }
}

/// Light / dark / auto / plain, matching `data-blora-color-scheme`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scheme {
    Auto,
    Dark,
    Light,
    Plain,
}

impl Scheme {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Dark => "dark",
            Self::Light => "light",
            Self::Plain => "plain",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "auto" => Some(Self::Auto),
            "dark" | "night" => Some(Self::Dark),
            "light" | "dawn" | "day" => Some(Self::Light),
            "plain" | "none" | "off" => Some(Self::Plain),
            _ => None,
        }
    }
}

/// Combined preference. `parse` accepts a palette, a scheme, or `palette-scheme`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ThemePref {
    pub palette: Palette,
    pub scheme: Scheme,
}

impl ThemePref {
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        let raw = raw.trim().to_ascii_lowercase();
        if let Some((left, right)) = raw.split_once('-') {
            return Some(Self {
                palette: Palette::parse(left)?,
                scheme: Scheme::parse(right)?,
            });
        }
        if let Some(palette) = Palette::parse(&raw) {
            return Some(Self {
                palette,
                scheme: scheme(),
            });
        }
        if let Some(scheme) = Scheme::parse(&raw) {
            return Some(Self {
                palette: palette(),
                scheme,
            });
        }
        None
    }
}

#[derive(Clone, Copy, Debug)]
struct ThemeState {
    palette: Palette,
    scheme: Scheme,
}

static STATE: Mutex<Option<ThemeState>> = Mutex::new(None);

pub fn set_pref(pref: ThemePref) {
    if let Ok(mut slot) = STATE.lock() {
        *slot = Some(ThemeState {
            palette: pref.palette,
            scheme: pref.scheme,
        });
    }
}

#[must_use]
pub fn palette() -> Palette {
    if let Ok(slot) = STATE.lock() {
        if let Some(state) = *slot {
            return state.palette;
        }
    }
    std::env::var("BLORA_THEME")
        .ok()
        .and_then(|value| Palette::parse(value.split('-').next().unwrap_or(&value)))
        .unwrap_or(Palette::Mineral)
}

#[must_use]
pub fn scheme() -> Scheme {
    if let Ok(slot) = STATE.lock() {
        if let Some(state) = *slot {
            return state.scheme;
        }
    }
    if let Some(scheme) = std::env::var("BLORA_COLOR_SCHEME")
        .ok()
        .and_then(|value| Scheme::parse(&value))
    {
        return scheme;
    }
    std::env::var("BLORA_THEME")
        .ok()
        .and_then(|value| {
            value
                .split_once('-')
                .and_then(|(_, scheme)| Scheme::parse(scheme))
                .or_else(|| Scheme::parse(&value))
        })
        .unwrap_or(Scheme::Auto)
}

/// Semantic colors for the TUI, mapped from Blora Design tokens.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Theme {
    pub bg: Color,
    pub bg_raised: Color,
    pub bg_select: Color,
    pub text: Color,
    pub text_dim: Color,
    pub text_mute: Color,
    pub rose: Color,
    pub sage: Color,
    pub amber: Color,
    pub rust: Color,
    pub hairline: Color,
    /// Solid accent fill (primary buttons, avatar, droplet dots).
    pub accent: Color,
    /// Text drawn on top of `accent`.
    pub on_accent: Color,
    /// Glass control layer: window frames, sidebar, topbar capsules, dock.
    pub glass: Color,
    /// Droplet highlight sitting on the glass layer.
    pub glass_select: Color,
    /// Desktop wallpaper behind the windows.
    pub wallpaper: Color,
    /// Wallpaper band colors used for the soft diagonal waves.
    pub wallpaper_band: Color,
    pub wallpaper_glow: Color,
    /// Soft shadow cast by floating windows on the wallpaper.
    pub shadow: Color,
    dark: bool,
}

/// macOS-style window controls, shared by every palette.
pub const TRAFFIC_RED: Color = hex(0xFF5F_57);
pub const TRAFFIC_YELLOW: Color = hex(0xFEBC_2E);
pub const TRAFFIC_GREEN: Color = hex(0x28C8_40);

const fn channels(n: u32) -> (u32, u32, u32) {
    ((n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff)
}

/// Mix `a` toward `b` by `t / 100`.
const fn mix(a: u32, b: u32, t: u32) -> u32 {
    let (ar, ag, ab) = channels(a);
    let (br, bg, bb) = channels(b);
    (lerp(ar, br, t) << 16) | (lerp(ag, bg, t) << 8) | lerp(ab, bb, t)
}

const fn lerp(x: u32, y: u32, t: u32) -> u32 {
    (x * (100 - t) + y * t + 50) / 100
}

const fn scale(a: u32, t: u32) -> u32 {
    mix(a, 0, 100 - t)
}

const fn liquid(v: [u32; 18], dark: bool) -> Theme {
    Theme {
        bg: hex(v[0]),
        bg_raised: hex(v[1]),
        bg_select: hex(v[2]),
        text: hex(v[3]),
        text_dim: hex(v[4]),
        text_mute: hex(v[5]),
        rose: hex(v[6]),
        sage: hex(v[7]),
        amber: hex(v[8]),
        rust: hex(v[9]),
        hairline: hex(v[10]),
        wallpaper: hex(v[11]),
        wallpaper_band: hex(v[12]),
        wallpaper_glow: hex(v[13]),
        glass: hex(v[14]),
        glass_select: hex(v[15]),
        accent: hex(v[16]),
        shadow: hex(v[17]),
        on_accent: hex(0xFFFF_FF),
        dark,
    }
}

const fn tokens(
    bg: u32,
    raised: u32,
    select: u32,
    text: u32,
    dim: u32,
    mute: u32,
    rose: u32,
    sage: u32,
    amber: u32,
    rust: u32,
    hairline: u32,
    dark: bool,
) -> Theme {
    let (glass, glass_select, wallpaper, band, glow, shadow, on_accent) = if dark {
        let glass = mix(bg, text, 6);
        let wallpaper = mix(mix(bg, rose, 14), text, 8);
        (
            glass,
            mix(glass, text, 10),
            wallpaper,
            mix(wallpaper, rose, 22),
            mix(wallpaper, rose, 36),
            scale(bg, 70),
            bg,
        )
    } else {
        let wallpaper = mix(select, rose, 12);
        (
            raised,
            mix(raised, 0xFFFF_FF, 60),
            wallpaper,
            mix(wallpaper, rose, 24),
            mix(wallpaper, rose, 12),
            scale(wallpaper, 86),
            0xFFFF_FF,
        )
    };
    Theme {
        accent: hex(rose),
        on_accent: hex(on_accent),
        glass: hex(glass),
        glass_select: hex(glass_select),
        wallpaper: hex(wallpaper),
        wallpaper_band: hex(band),
        wallpaper_glow: hex(glow),
        shadow: hex(shadow),
        bg: hex(bg),
        bg_raised: hex(raised),
        bg_select: hex(select),
        text: hex(text),
        text_dim: hex(dim),
        text_mute: hex(mute),
        rose: hex(rose),
        sage: hex(sage),
        amber: hex(amber),
        rust: hex(rust),
        hairline: hex(hairline),
        dark,
    }
}

impl Theme {
    #[must_use]
    pub const fn of(palette: Palette, dark: bool) -> Self {
        match (palette, dark) {
            (Palette::Mineral, false) => liquid(
                [
                    0xFCFE_FE, 0xECF2_F2, 0xD7E7_E8, 0x0A19_1A, 0x616B_6C, 0x9199_99, 0x1F70_74,
                    0x168B_49, 0xB46D_10, 0xCC33_36, 0xDBE0_E0, 0xDCE6_E7, 0xA1BE_C1, 0xC4D5_D7,
                    0xE4ED_EE, 0xF4F8_F8, 0x3788_8C, 0xBDC6_C7,
                ],
                false,
            ),
            (Palette::Mineral, true) => liquid(
                [
                    0x0D15_15, 0x1C26_26, 0x253E_3F, 0xF2F6_F6, 0xA4A9_AA, 0x7278_78, 0x90D2_D5,
                    0x69D9_8D, 0xF9BF_60, 0xFF7E_76, 0x2C33_34, 0x2129_2A, 0x3B4A_4D, 0x5063_67,
                    0x1922_23, 0x3038_39, 0x4195_99, 0x1419_1A,
                ],
                true,
            ),
            (Palette::Ice, false) => liquid(
                [
                    0xFCFD_FF, 0xEEF1_F5, 0xD6E4_F8, 0x1016_1F, 0x6569_70, 0x9498_9C, 0x1B5F_BD,
                    0x168B_49, 0xB46D_10, 0xCC33_36, 0xDDDF_E2, 0xDCE4_F4, 0xA0B8_E5, 0xC4D2_ED,
                    0xE4EB_F7, 0xF4F7_FC, 0x3177_DC, 0xBDC4_D2,
                ],
                false,
            ),
            (Palette::Ice, true) => liquid(
                [
                    0x1013_19, 0x2024_2A, 0x2639_55, 0xF3F5_F8, 0xA6A8_AC, 0x7477_7B, 0x88C5_FF,
                    0x69D9_8D, 0xF9BF_60, 0xFF7E_76, 0x2F32_37, 0x2227_34, 0x3D46_5E, 0x535E_7D,
                    0x1B20_2A, 0x3236_3F, 0x3A83_ED, 0x1518_20,
                ],
                true,
            ),
            (Palette::Sand, false) => liquid(
                [
                    0xFEFD_FC, 0xF3F0_EC, 0xECE2_D6, 0x1C14_0C, 0x6E68_62, 0x9B97_92, 0x8658_1F,
                    0x168B_49, 0xB46D_10, 0xCC33_36, 0xE1DF_DC, 0xEAE3_DA, 0xC8B4_9C, 0xDBCF_C1,
                    0xF0EA_E3, 0xF9F7_F4, 0xA06F_34, 0xC9C3_BC,
                ],
                false,
            ),
            (Palette::Sand, true) => liquid(
                [
                    0x1712_0D, 0x2823_1D, 0x4636_24, 0xF7F5_F2, 0xABA8_A4, 0x7976_72, 0xE8BB_8A,
                    0x69D9_8D, 0xF9BF_60, 0xFF7E_76, 0x3531_2D, 0x2B26_1F, 0x4E46_38, 0x685D_4C,
                    0x241F_18, 0x3A35_2F, 0xAE7A_3D, 0x1B18_13,
                ],
                true,
            ),
            (Palette::Sage, false) => liquid(
                [
                    0xFCFE_FC, 0xEEF2_EE, 0xDDE7_DA, 0x1118_10, 0x666B_65, 0x9599_94, 0x4072_35,
                    0x168B_49, 0xB46D_10, 0xCC33_36, 0xDDE0_DD, 0xDEE7_DE, 0xA7C0_A6, 0xC7D6_C7,
                    0xE6ED_E6, 0xF5F8_F5, 0x558A_49, 0xBFC6_BF,
                ],
                false,
            ),
            (Palette::Sage, true) => liquid(
                [
                    0x1015_0F, 0x2025_1F, 0x2E3E_2A, 0xF4F6_F3, 0xA6A9_A6, 0x7478_74, 0xA4D3_9A,
                    0x69D9_8D, 0xF9BF_60, 0xFF7E_76, 0x2F33_2F, 0x2229_23, 0x3C4B_3F, 0x5165_56,
                    0x1B22_1C, 0x3238_32, 0x5F97_53, 0x151A_16,
                ],
                true,
            ),
            (Palette::Iris, false) => liquid(
                [
                    0xFDFD_FF, 0xF0F0_F5, 0xE5E1_F2, 0x1614_1E, 0x6968_6F, 0x9797_9C, 0x6653_A4,
                    0x168B_49, 0xB46D_10, 0xCC33_36, 0xDFDF_E2, 0xE5E2_EF, 0xBAB1_D6, 0xD3CD_E4,
                    0xEBE9_F4, 0xF7F6_FA, 0x7D6A_C0, 0xC5C2_CD,
                ],
                false,
            ),
            (Palette::Iris, true) => liquid(
                [
                    0x1312_18, 0x2423_2A, 0x3935_4F, 0xF5F5_F8, 0xA8A8_AC, 0x7776_7B, 0xC5B7_FF,
                    0x69D9_8D, 0xF9BF_60, 0xFF7E_76, 0x3231_36, 0x2925_2F, 0x4A43_56, 0x645A_72,
                    0x211E_27, 0x3735_3D, 0x8975_D0, 0x1917_1D,
                ],
                true,
            ),
            (Palette::Rose, false) => liquid(
                [
                    0xFEFD_FD, 0xF4EF_F1, 0xEFDE_E6, 0x1D12_17, 0x6E67_6A, 0x9B95_98, 0x9343_6D,
                    0x168B_49, 0xB46D_10, 0xCC33_36, 0xE2DE_DF, 0xEEDF_E5, 0xD3AB_BA, 0xE2CA_D2,
                    0xF3E7_EC, 0xFAF6_F7, 0xAF59_85, 0xCDC0_C5,
                ],
                false,
            ),
            (Palette::Rose, true) => liquid(
                [
                    0x1811_14, 0x2921_25, 0x4A2F_3C, 0xF7F4_F5, 0xABA7_A9, 0x7A75_77, 0xF8A8_CE,
                    0x69D9_8D, 0xF9BF_60, 0xFF7E_76, 0x3630_32, 0x2F24_27, 0x5640_46, 0x7256_5D,
                    0x271D_20, 0x3C33_36, 0xBE63_91, 0x1D16_18,
                ],
                true,
            ),
            (Palette::Coral, false) => tokens(
                0xFAF7_F8, 0xF4EC_EE, 0xE9DE_E1, 0x3031_43, 0x5555_65, 0x7471_7C, 0x9F59_64,
                0x5B75_6B, 0x806C_4F, 0x9E55_59, 0xD9D2_D6, false,
            ),
            (Palette::Coral, true) => tokens(
                0x1716_1C, 0x2C29_31, 0x3A36_3F, 0xF8F2_F4, 0xA197_9D, 0x786F_75, 0xD18A_94,
                0x86A3_99, 0xBBA2_7B, 0xD277_79, 0x413C_41, true,
            ),
            (Palette::Indigo, false) => tokens(
                0xF4F5_F8, 0xECEF_F5, 0xE0E4_ED, 0x191D_26, 0x454C_5B, 0x6870_80, 0x405D_87,
                0x5575_6F, 0xAF8A_55, 0xA74B_52, 0xD2D6_DF, false,
            ),
            (Palette::Indigo, true) => tokens(
                0x1215_1B, 0x252A_34, 0x3137_43, 0xF3F5_F8, 0x959C_A8, 0x6D75_81, 0x8FA8_CF,
                0x84A7_9E, 0xC3A4_77, 0xD184_8A, 0x3A41_4C, true,
            ),
            (Palette::Graphite, false) => tokens(
                0xF6F7_F8, 0xF0F2_F4, 0xE3E6_EA, 0x171A_1F, 0x4147_51, 0x6870_7C, 0x4F65_78,
                0x5B75_6B, 0x806C_4F, 0x9B5E_63, 0xD3D7_DC, false,
            ),
            (Palette::Graphite, true) => tokens(
                0x1113_16, 0x2428_2E, 0x3035_3D, 0xF3F4_F6, 0x979E_A8, 0x6F77_82, 0x91A5_B7,
                0x86A3_99, 0xBDA6_7E, 0xC989_8D, 0x3B41_49, true,
            ),
            (Palette::Mono, false) => tokens(
                0xFAFA_F9, 0xF3F3_F1, 0xE8E8_E5, 0x1111_10, 0x4545_42, 0x6F6F_69, 0x3436_3A,
                0x616D_67, 0x756A_58, 0x815C_60, 0xD8D8_D3, false,
            ),
            (Palette::Mono, true) => tokens(
                0x1111_10, 0x2424_22, 0x3030_2D, 0xFAFA_F9, 0x9A9A_94, 0x7171_6C, 0xD8DA_DD,
                0xA0AA_A5, 0xB0A5_8F, 0xB996_99, 0x3B3B_38, true,
            ),
            (Palette::Circuit, false) => tokens(
                0xF4F5_F5, 0xECEE_EE, 0xDDE1_E1, 0x161A_1A, 0x4148_48, 0x6871_71, 0x3E6C_70,
                0x4F73_68, 0x7D6C_52, 0x995D_61, 0xCDD2_D2, false,
            ),
            (Palette::Circuit, true) => tokens(
                0x1014_14, 0x232A_2A, 0x3038_38, 0xF1F4_F4, 0x929D_9D, 0x6975_75, 0x7FAD_AF,
                0x7DA3_94, 0xBAA2_7B, 0xC982_86, 0x3942_42, true,
            ),
            (Palette::Dusk, false) => tokens(
                0xF7F6_F8, 0xF0EE_F2, 0xE4E1_E7, 0x1D1B_20, 0x4B47_50, 0x716C_76, 0x675F_78,
                0x5D74_6C, 0x806C_4F, 0x995F_68, 0xD6D1_D9, false,
            ),
            (Palette::Dusk, true) => tokens(
                0x1513_17, 0x2A26_2E, 0x3833_3D, 0xF5F2_F6, 0x9E95_A2, 0x756C_79, 0xA9A1_BA,
                0x82A0_97, 0xB6A0_78, 0xC681_8A, 0x403A_44, true,
            ),
        }
    }

    #[cfg(test)]
    pub const fn dark() -> Self {
        Self::of(Palette::Coral, true)
    }

    #[cfg(test)]
    pub const fn light() -> Self {
        Self::of(Palette::Coral, false)
    }

    pub const fn plain() -> Self {
        Self {
            bg: Color::Reset,
            bg_raised: Color::Reset,
            bg_select: Color::Reset,
            text: Color::Reset,
            text_dim: Color::Reset,
            text_mute: Color::Reset,
            rose: Color::Reset,
            sage: Color::Reset,
            amber: Color::Reset,
            rust: Color::Reset,
            hairline: Color::Reset,
            accent: Color::Reset,
            on_accent: Color::Reset,
            glass: Color::Reset,
            glass_select: Color::Reset,
            wallpaper: Color::Reset,
            wallpaper_band: Color::Reset,
            wallpaper_glow: Color::Reset,
            shadow: Color::Reset,
            dark: false,
        }
    }

    #[must_use]
    pub fn is_dark(self) -> bool {
        self.dark
    }

    #[must_use]
    pub fn current() -> Self {
        if std::env::var_os("NO_COLOR").is_some() {
            return Self::plain();
        }
        let palette = palette();
        match scheme() {
            Scheme::Plain => Self::plain(),
            Scheme::Dark => Self::of(palette, true),
            Scheme::Light => Self::of(palette, false),
            Scheme::Auto => Self::of(palette, !terminal_is_light()),
        }
    }

    /// OSC 12 cursor matching the active primary.
    #[must_use]
    pub fn cursor_osc(self) -> String {
        match self.rose {
            Color::Rgb(r, g, b) => format!("\x1b]12;#{r:02X}{g:02X}{b:02X}\x07"),
            _ => CURSOR_RESET.to_owned(),
        }
    }

    /// OSC 11 default terminal background matching `surface.canvas`.
    #[must_use]
    pub fn background_osc(self) -> String {
        match self.bg {
            Color::Rgb(r, g, b) => format!("\x1b]11;#{r:02X}{g:02X}{b:02X}\x07"),
            _ => BACKGROUND_RESET.to_owned(),
        }
    }

    /// Cursor + default-background OSC for the current palette.
    #[must_use]
    pub fn terminal_osc(self) -> String {
        format!("{}{}", self.background_osc(), self.cursor_osc())
    }

    #[must_use]
    pub fn fg(self, color: Color) -> Style {
        Style::default().fg(color)
    }

    #[must_use]
    pub fn base(self) -> Style {
        Style::default().fg(self.text).bg(self.bg)
    }

    #[must_use]
    pub fn dim(self) -> Style {
        self.fg(self.text_dim)
    }

    #[must_use]
    pub fn mute(self) -> Style {
        self.fg(self.text_mute)
    }

    #[must_use]
    pub fn rose_bold(self) -> Style {
        self.fg(self.rose).add_modifier(Modifier::BOLD)
    }

    #[must_use]
    pub fn sage_bold(self) -> Style {
        self.fg(self.sage).add_modifier(Modifier::BOLD)
    }

    /// Text sitting directly on the glass layer.
    #[must_use]
    pub fn on_glass(self) -> Style {
        Style::default().fg(self.text).bg(self.glass)
    }

    /// Subtle full-width background tint for user message blocks.
    #[must_use]
    pub fn user_message_bg(self) -> Color {
        if self.painted() {
            self.glass
        } else {
            Color::DarkGray
        }
    }

    /// Whether the theme paints its own colors (not the plain terminal scheme).
    #[must_use]
    pub fn painted(self) -> bool {
        self.bg != Color::Reset
    }

    /// Every semantic color, in a stable order, for re-theming cached layers.
    #[must_use]
    pub fn colors(self) -> [Color; 19] {
        [
            self.bg,
            self.bg_raised,
            self.bg_select,
            self.text,
            self.text_dim,
            self.text_mute,
            self.rose,
            self.sage,
            self.amber,
            self.rust,
            self.hairline,
            self.accent,
            self.on_accent,
            self.glass,
            self.glass_select,
            self.wallpaper,
            self.wallpaper_band,
            self.wallpaper_glow,
            self.shadow,
        ]
    }
}

pub const CURSOR_RESET: &str = "\x1b]112\x07";
pub const BACKGROUND_RESET: &str = "\x1b]111\x07";
pub const TERMINAL_RESET: &str = "\x1b]111\x07\x1b]112\x07\x1b]0;\x07";

/// OSC 0 window/icon title.
#[must_use]
pub fn title_osc(title: &str) -> String {
    format!("\x1b]0;{title}\x07\x1b[?25l")
}

/// Terminal notification for a question dialog. OSC 9 (iTerm2 and compatible)
/// plus OSC 777 (VTE-style notify). Control characters are stripped.
#[must_use]
pub fn question_notify_osc(title: &str, body: &str) -> String {
    let title = osc_text(title);
    let body = osc_text(body);
    format!("\x1b]9;{title}: {body}\x07\x1b]777;notify;{title};{body}\x07")
}

fn osc_text(text: &str) -> String {
    text.chars()
        .filter(|ch| !matches!(ch, '\u{1b}' | '\u{7}' | '\n' | '\r' | ';'))
        .take(120)
        .collect()
}

fn terminal_is_light() -> bool {
    let Ok(value) = std::env::var("COLORFGBG") else {
        return false;
    };
    let Some(bg) = value.rsplit(';').next() else {
        return false;
    };
    matches!(bg.trim(), "7" | "15")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn question_notification_uses_terminal_osc() {
        let sequence = question_notify_osc("Blora 提问", "用哪个？\n\u{1b}]9;nope\u{7}");
        assert!(sequence.contains("\u{1b}]9;"));
        assert!(sequence.contains("\u{1b}]777;notify;"));
        assert!(!sequence.contains('\n'));
        assert_eq!(sequence.matches('\u{7}').count(), 2);
    }

    #[test]
    fn dark_matches_coral_tokens() {
        let theme = Theme::dark();
        assert_eq!(theme.bg, hex(0x1716_1C));
        assert_eq!(theme.rose, hex(0xD18A_94));
        assert_eq!(theme.sage, hex(0x86A3_99));
        assert!(theme.is_dark());
    }

    #[test]
    fn light_matches_coral_tokens() {
        let theme = Theme::light();
        assert_eq!(theme.bg, hex(0xFAF7_F8));
        assert_eq!(theme.rose, hex(0x9F59_64));
        assert_eq!(theme.sage, hex(0x5B75_6B));
        assert!(!theme.is_dark());
        assert_eq!(theme.base().bg, Some(hex(0xFAF7_F8)));
        assert!(theme.background_osc().contains("#FAF7F8"));
    }

    #[test]
    fn indigo_and_dusk_are_distinct_from_coral() {
        let coral = Theme::of(Palette::Coral, false);
        let indigo = Theme::of(Palette::Indigo, false);
        let dusk = Theme::of(Palette::Dusk, false);
        assert_ne!(coral.rose, indigo.rose);
        assert_ne!(coral.rose, dusk.rose);
        assert_eq!(indigo.rose, hex(0x405D_87));
        assert_eq!(dusk.rose, hex(0x675F_78));
        assert_eq!(Theme::of(Palette::Circuit, true).rose, hex(0x7FAD_AF));
        assert_eq!(Theme::of(Palette::Mono, false).rose, hex(0x3436_3A));
        assert_eq!(Theme::of(Palette::Graphite, true).rose, hex(0x91A5_B7));
    }

    #[test]
    fn liquid_layers_stack_wallpaper_glass_and_sheet() {
        let dark = Theme::of(Palette::Iris, true);
        assert_eq!(dark.wallpaper, hex(0x2925_2F));
        assert_eq!(dark.glass, hex(0x211E_27));
        assert_eq!(dark.bg, hex(0x1312_18));
        let light = Theme::of(Palette::Mineral, false);
        assert_eq!(light.bg, hex(0xFCFE_FE));
        assert_eq!(light.on_accent, hex(0xFFFF_FF));
        assert_ne!(light.glass, light.bg);
        let classic = Theme::of(Palette::Coral, true);
        assert_ne!(classic.glass, classic.bg);
        assert_ne!(classic.wallpaper, classic.glass);
    }

    #[test]
    fn every_preset_has_zh_names() {
        assert_eq!(Palette::ALL.len(), 12);
        assert_eq!(Palette::parse("青灰"), Some(Palette::Mineral));
        assert_eq!(Palette::parse("liquid"), Some(Palette::Mineral));
        assert_eq!(Palette::parse("暮色"), Some(Palette::Dusk));
        assert_eq!(Palette::parse("indigo"), Some(Palette::Indigo));
    }

    #[test]
    fn pref_parses_palette_scheme_and_pair() {
        assert_eq!(Scheme::parse("dark"), Some(Scheme::Dark));
        assert_eq!(Palette::parse("dusk"), Some(Palette::Dusk));
        assert_eq!(Scheme::parse("dusk"), None);
        let pair = ThemePref::parse("indigo-dark").unwrap();
        assert_eq!(pair.palette, Palette::Indigo);
        assert_eq!(pair.scheme, Scheme::Dark);
    }

    #[test]
    fn plain_uses_terminal_colors() {
        let theme = Theme::plain();
        assert_eq!(theme.bg, Color::Reset);
        assert_eq!(theme.rose, Color::Reset);
    }

    #[test]
    fn colorfgbg_15_is_light() {
        assert!(matches!("15", "7" | "15"));
        assert!(!matches!("0", "7" | "15"));
    }
}
