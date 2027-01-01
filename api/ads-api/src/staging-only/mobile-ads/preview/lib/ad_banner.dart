import 'dart:async';

import 'package:flutter/material.dart';

import 'ad_client.dart';

/// Adds up how long enough of the ad has shown without a break.
class ViewTimer {
  ViewTimer({required this.visibleMs, required this.shownPercent});
  final int visibleMs, shownPercent;
  int _shownFor = 0;
  int get shownFor => _shownFor;

  /// Returns true once the ad has been seen for long enough.
  bool add(int milliseconds, {required int percent, required bool uncovered}) {
    _shownFor = uncovered && percent >= shownPercent ? _shownFor + milliseconds : 0;
    return _shownFor >= visibleMs;
  }
}

/// One 320 by 50 test ad. It always keeps its space, so the app never jumps.
class AdBanner extends StatefulWidget {
  const AdBanner({super.key, required this.client, required this.app, this.onEvent, this.onOpen, this.onAd});
  final AdClient client;
  final AppDetails app;
  final void Function(String event)? onEvent;
  final void Function(Uri page)? onOpen;
  final void Function(TestAd? ad)? onAd;

  @override
  State<AdBanner> createState() => _AdBannerState();
}

class _AdBannerState extends State<AdBanner> with WidgetsBindingObserver {
  static const _step = Duration(milliseconds: 200);
  TestAd? _ad;
  bool _pictureReady = false, _tapping = false;
  Timer? _timer;
  ViewTimer? _view;
  final _clock = Stopwatch();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _load();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    final answer = await widget.client.request(widget.app);
    if (!mounted) return;
    setState(() => _ad = answer.ad);
    widget.onAd?.call(answer.ad);
    widget.onEvent?.call(answer.ad == null ? 'no_ad:${answer.reason}' : 'ad');
  }

  /// Time counts only after the picture has loaded.
  void _start(TestAd ad) {
    if (!mounted || _pictureReady) return;
    _pictureReady = true;
    _view = ViewTimer(visibleMs: ad.visibleMs, shownPercent: ad.shownPercent);
    _clock.start();
    _timer = Timer.periodic(_step, (_) => _check(ad));
  }

  /// The part of the banner inside the screen and inside any list that holds it.
  int _percentShown() {
    final box = context.findRenderObject();
    if (box is! RenderBox || !box.hasSize || box.size.isEmpty) return 0;
    final whole = box.localToGlobal(Offset.zero) & box.size;
    var shown = whole.intersect(Offset.zero & MediaQuery.sizeOf(context));
    final list = Scrollable.maybeOf(context)?.context.findRenderObject();
    if (list is RenderBox) shown = shown.intersect(list.localToGlobal(Offset.zero) & list.size);
    if (shown.width <= 0 || shown.height <= 0) return 0;
    return (100 * shown.width * shown.height / (whole.width * whole.height)).floor();
  }

  Future<void> _check(TestAd ad) async {
    final passed = _clock.elapsedMilliseconds, percent = _percentShown();
    _clock.reset();
    final state = WidgetsBinding.instance.lifecycleState;
    final uncovered = (state == null || state == AppLifecycleState.resumed) && (ModalRoute.of(context)?.isCurrent ?? true);
    // A long gap means the app was asleep, so it must not count as time on screen.
    if (!_view!.add(passed > 1000 ? 0 : passed, percent: percent, uncovered: uncovered)) return;
    _timer?.cancel();
    final answer = await widget.client.view(ad, visibleMs: _view!.shownFor, shownPercent: percent);
    widget.onEvent?.call(answer.counted ? 'view' : 'view_refused:${answer.reason}');
  }

  Future<void> _tap(TestAd ad) async {
    if (_tapping) return;
    _tapping = true;
    final answer = await widget.client.tap(ad);
    _tapping = false;
    if (!mounted) return;
    widget.onEvent?.call(answer.counted ? 'tap' : 'tap_refused:${answer.reason}');
    if (answer.open != null) widget.onOpen?.call(answer.open!);
  }

  @override
  Widget build(BuildContext context) {
    final ad = _ad;
    return SizedBox(
      width: 320,
      height: 50,
      child: ad == null
          ? null
          : Semantics(
              button: true,
              label: '${ad.label}. ${ad.description}',
              excludeSemantics: true,
              onTap: () => _tap(ad),
              child: GestureDetector(
                onTap: () => _tap(ad),
                child: Stack(
                  fit: StackFit.expand,
                  children: [
                    Image.network(
                      ad.picture.toString(),
                      fit: BoxFit.cover,
                      frameBuilder: (_, child, frame, _) {
                        if (frame != null) WidgetsBinding.instance.addPostFrameCallback((_) => _start(ad));
                        return child;
                      },
                      errorBuilder: (_, _, _) => const SizedBox.shrink(),
                    ),
                    Align(
                      alignment: Alignment.topRight,
                      child: Container(
                        color: Colors.white,
                        padding: const EdgeInsets.symmetric(horizontal: 4),
                        child: Text(ad.label, style: const TextStyle(fontSize: 12, height: 1.3, color: Color(0xFF0F172A))),
                      ),
                    ),
                  ],
                ),
              ),
            ),
    );
  }
}
