using System.Windows;
using Windows.UI.ViewManagement;
using Wpf.Ui.Appearance;
using WpfColor = System.Windows.Media.Color;

namespace MarkdownReader.Services;

internal sealed record AccentTokens(string Text, string Fill, string OnFill);

internal sealed record SystemAccentPalette(WpfColor Base, AccentTokens Light, AccentTokens Dark);

internal sealed class SystemAccentService : IDisposable
{
    private static readonly WpfColor LightPaper = WpfColor.FromRgb(252, 252, 253);
    private static readonly WpfColor DarkPaper = WpfColor.FromRgb(24, 26, 31);
    private static readonly WpfColor WhiteInk = WpfColor.FromRgb(255, 255, 255);
    private static readonly WpfColor DarkInk = WpfColor.FromRgb(17, 19, 24);
    private static readonly WpfColor DefaultLightAccent = WpfColor.FromRgb(37, 99, 235);
    private static readonly WpfColor DefaultDarkAccent = WpfColor.FromRgb(96, 165, 250);

    private readonly object sync = new();
    private readonly UISettings? uiSettings;
    private SystemAccentPalette current;
    private bool disposed;

    public SystemAccentPalette Current
    {
        get { lock (sync) return current; }
    }

    public event Action<SystemAccentPalette>? Changed;

    public SystemAccentService()
    {
        try
        {
            uiSettings = new UISettings();
            uiSettings.ColorValuesChanged += OnColorValuesChanged;
        }
        catch
        {
            uiSettings = null;
        }

        current = ReadPalette();
    }

    public bool Refresh()
    {
        SystemAccentPalette next;
        lock (sync)
        {
            if (disposed)
                return false;

            next = ReadPalette();
            if (next == current)
                return false;

            current = next;
        }

        Changed?.Invoke(next);
        return true;
    }

    public void Dispose()
    {
        lock (sync)
        {
            if (disposed)
                return;
            disposed = true;
        }
        if (uiSettings is not null)
            uiSettings.ColorValuesChanged -= OnColorValuesChanged;
    }

    private void OnColorValuesChanged(UISettings sender, object args) => Refresh();

    private SystemAccentPalette ReadPalette()
    {
        if (uiSettings is not null)
        {
            try
            {
                var baseColor = ToWpfColor(uiSettings.GetColorValue(UIColorType.Accent));
                var dark1 = ToWpfColor(uiSettings.GetColorValue(UIColorType.AccentDark1));
                var dark2 = ToWpfColor(uiSettings.GetColorValue(UIColorType.AccentDark2));
                var light2 = ToWpfColor(uiSettings.GetColorValue(UIColorType.AccentLight2));
                var light3 = ToWpfColor(uiSettings.GetColorValue(UIColorType.AccentLight3));

                var lightFill = EnsureContrast(dark1, LightPaper, 3.0, darken: true);
                var lightTextSeed = ContrastRatio(dark1, LightPaper) >= 4.5 ? dark1 : dark2;
                var lightText = EnsureContrast(lightTextSeed, LightPaper, 4.5, darken: true);

                var darkFill = EnsureContrast(light2, DarkPaper, 3.0, darken: false);
                var darkTextSeed = ContrastRatio(light2, DarkPaper) >= 4.5 ? light2 : light3;
                var darkText = EnsureContrast(darkTextSeed, DarkPaper, 4.5, darken: false);

                return new SystemAccentPalette(
                    baseColor,
                    new AccentTokens(ToHex(lightText), ToHex(lightFill), ChooseOnFill(lightFill)),
                    new AccentTokens(ToHex(darkText), ToHex(darkFill), ChooseOnFill(darkFill)));
            }
            catch
            {
                // Fall back to DWM / WPF system accent below.
            }
        }

        try
        {
            var baseColor = ApplicationAccentColorManager.GetColorizationColor();
            if (baseColor.A == 0)
                baseColor = SystemParameters.WindowGlassColor;
            if (baseColor.A > 0)
            {
                var opaque = WpfColor.FromRgb(baseColor.R, baseColor.G, baseColor.B);
                var lightFill = EnsureContrast(opaque, LightPaper, 3.0, darken: true);
                var lightText = EnsureContrast(opaque, LightPaper, 4.5, darken: true);
                var darkFill = EnsureContrast(opaque, DarkPaper, 3.0, darken: false);
                var darkText = EnsureContrast(opaque, DarkPaper, 4.5, darken: false);
                return new SystemAccentPalette(
                    opaque,
                    new AccentTokens(ToHex(lightText), ToHex(lightFill), ChooseOnFill(lightFill)),
                    new AccentTokens(ToHex(darkText), ToHex(darkFill), ChooseOnFill(darkFill)));
            }
        }
        catch
        {
            // Fall back to Folio default accent below.
        }

        return new SystemAccentPalette(
            DefaultLightAccent,
            new AccentTokens(ToHex(DefaultLightAccent), ToHex(DefaultLightAccent), ChooseOnFill(DefaultLightAccent)),
            new AccentTokens(ToHex(DefaultDarkAccent), ToHex(DefaultDarkAccent), ChooseOnFill(DefaultDarkAccent)));
    }

    private static WpfColor ToWpfColor(Windows.UI.Color color) => WpfColor.FromRgb(color.R, color.G, color.B);

    private static string ToHex(WpfColor color) => $"#{color.R:x2}{color.G:x2}{color.B:x2}";

    private static string ChooseOnFill(WpfColor fill) =>
        ContrastRatio(fill, WhiteInk) >= ContrastRatio(fill, DarkInk) ? "#ffffff" : "#111318";

    private static WpfColor EnsureContrast(WpfColor color, WpfColor background, double minRatio, bool darken)
    {
        if (ContrastRatio(color, background) >= minRatio)
            return color;

        var (h, s, l) = RgbToHsl(color);
        var low = darken ? 0.0 : l;
        var high = darken ? l : 1.0;
        var best = HslToRgb(h, s, darken ? 0.0 : 1.0);

        for (var i = 0; i < 14; i++)
        {
            var mid = (low + high) * 0.5;
            var candidate = HslToRgb(h, s, mid);
            if (ContrastRatio(candidate, background) >= minRatio)
            {
                best = candidate;
                if (darken)
                    low = mid;
                else
                    high = mid;
            }
            else
            {
                if (darken)
                    high = mid;
                else
                    low = mid;
            }
        }

        return best;
    }

    private static double ContrastRatio(WpfColor a, WpfColor b)
    {
        var l1 = RelativeLuminance(a);
        var l2 = RelativeLuminance(b);
        return (Math.Max(l1, l2) + 0.05) / (Math.Min(l1, l2) + 0.05);
    }

    private static double RelativeLuminance(WpfColor c) =>
        0.2126 * Linearize(c.R) + 0.7152 * Linearize(c.G) + 0.0722 * Linearize(c.B);

    private static double Linearize(byte channel)
    {
        var c = channel / 255.0;
        return c <= 0.04045 ? c / 12.92 : Math.Pow((c + 0.055) / 1.055, 2.4);
    }

    private static (double H, double S, double L) RgbToHsl(WpfColor color)
    {
        var r = color.R / 255.0;
        var g = color.G / 255.0;
        var b = color.B / 255.0;
        var max = Math.Max(r, Math.Max(g, b));
        var min = Math.Min(r, Math.Min(g, b));
        var l = (max + min) * 0.5;
        if (Math.Abs(max - min) < 1e-6)
            return (0, 0, l);

        var d = max - min;
        var s = l > 0.5 ? d / (2.0 - max - min) : d / (max + min);
        double h;
        if (max == r)
            h = (g - b) / d + (g < b ? 6.0 : 0.0);
        else if (max == g)
            h = (b - r) / d + 2.0;
        else
            h = (r - g) / d + 4.0;
        return (h / 6.0, s, l);
    }

    private static WpfColor HslToRgb(double h, double s, double l)
    {
        if (s <= 1e-6)
        {
            var gray = (byte)Math.Clamp(Math.Round(l * 255.0), 0, 255);
            return WpfColor.FromRgb(gray, gray, gray);
        }

        var q = l < 0.5 ? l * (1.0 + s) : l + s - l * s;
        var p = 2.0 * l - q;
        return WpfColor.FromRgb(
            (byte)Math.Clamp(Math.Round(HueToRgb(p, q, h + 1.0 / 3.0) * 255.0), 0, 255),
            (byte)Math.Clamp(Math.Round(HueToRgb(p, q, h) * 255.0), 0, 255),
            (byte)Math.Clamp(Math.Round(HueToRgb(p, q, h - 1.0 / 3.0) * 255.0), 0, 255));
    }

    private static double HueToRgb(double p, double q, double t)
    {
        if (t < 0) t += 1.0;
        if (t > 1) t -= 1.0;
        if (t < 1.0 / 6.0) return p + (q - p) * 6.0 * t;
        if (t < 0.5) return q;
        if (t < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - t) * 6.0;
        return p;
    }
}
