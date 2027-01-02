import 'package:flutter/material.dart';

import 'ad_banner.dart';
import 'ad_client.dart';

/// A made-up app. The same values are in try-it.cjs.
final realApp = AppDetails(slotCode: 'app_bustimesbottom01', packageName: 'ng.example.bustimes', signingKeySha256: 'a1' * 32);
final copiedApp = AppDetails(slotCode: realApp.slotCode, packageName: 'ng.example.copycat', signingKeySha256: realApp.signingKeySha256);

void main() => runApp(BusTimesApp(client: AdClient(server: Uri.base)));

enum AdChoice { basic, advanced }

const _messages = {
  'ad': 'A test ad arrived.',
  'view': 'View counted. Test ads earn nothing.',
  'tap': 'Tap counted. Test ads earn nothing.',
  'wrong_app': 'This code belongs to another app.',
  'unknown_slot': 'This ad slot was not found.',
  'paused': 'This ad slot is paused.',
  'no_answer': 'CRIMFIG did not answer. The app still works.',
  'repeated': 'It was already counted.',
  'too_late': 'It came too late.',
  'not_viewed_yet': 'The ad was not on screen long enough yet.',
  'not_seen_long_enough': 'The ad was not on screen long enough.',
  'other_visit': 'It came from another app visit.',
  'bad_code': 'The ad code is not genuine.',
};

String explain(String event) {
  final [kind, ...rest] = event.split(':');
  if (rest.isEmpty) return _messages[kind] ?? kind;
  final what = switch (kind) { 'no_ad' => 'No ad.', 'view_refused' => 'View not counted.', _ => 'Tap not counted.' };
  return '$what ${_messages[rest.first] ?? rest.first}';
}

class BusTimesApp extends StatefulWidget {
  const BusTimesApp({super.key, required this.client});
  final AdClient client;
  @override
  State<BusTimesApp> createState() => _BusTimesAppState();
}

class _BusTimesAppState extends State<BusTimesApp> {
  ThemeMode _mode = ThemeMode.system;
  ThemeData _theme(Brightness brightness) =>
      ThemeData(colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xFF2563EB), brightness: brightness));

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'Bus Times (CRIMFIG test app)',
    debugShowCheckedModeBanner: false,
    theme: _theme(Brightness.light),
    darkTheme: _theme(Brightness.dark),
    themeMode: _mode,
    home: HomePage(client: widget.client, onMode: (mode) => setState(() => _mode = mode)),
  );
}

class HomePage extends StatefulWidget {
  const HomePage({super.key, required this.client, required this.onMode});
  final AdClient client;
  final void Function(ThemeMode mode) onMode;
  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  static const _buses = [
    ('06:30', 'Ikeja to Yaba'), ('07:00', 'Yaba to Lekki'), ('07:45', 'Ikeja to Ajah'), ('08:15', 'Oshodi to CMS'),
    ('09:00', 'Lekki to Ikeja'), ('10:30', 'Yaba to Oshodi'), ('12:00', 'CMS to Ajah'), ('14:15', 'Ajah to Ikeja'),
  ];

  /// Null means no answer, which is treated as Basic.
  AdChoice? _choice;
  AppDetails _app = realApp;
  TestAd? _ad;
  int _adNumber = 0;
  final _events = <String>[];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _ask());
  }

  void _log(String event) {
    if (mounted) setState(() => _events.insert(0, explain(event)));
  }

  void _newAd(AppDetails app) => setState(() {
    _app = app;
    _ad = null;
    _adNumber++;
  });

  Future<void> _ask() async {
    final choice = await showDialog<AdChoice>(context: context, barrierDismissible: true, builder: (_) => const ChoiceQuestion());
    if (choice != null && mounted) setState(() => _choice = choice);
  }

  void _opened(Uri page) => showDialog<void>(
    context: context,
    builder: (context) => AlertDialog(
      title: const Text('The ad would open'),
      content: Text('$page\n\nOn a phone, this opens in the browser.'),
      actions: [TextButton(onPressed: () => Navigator.pop(context), child: const Text('Close'))],
    ),
  );

  @override
  Widget build(BuildContext context) {
    final wide = MediaQuery.sizeOf(context).width >= 760;
    final tests = TestPanel(
      events: _events,
      onNew: () => _newAd(realApp),
      onCopied: () => _newAd(copiedApp),
      onRepeat: _ad == null
          ? null
          : () async {
              final answer = await widget.client.view(_ad!, visibleMs: 1000, shownPercent: 100);
              _log(answer.counted ? 'view' : 'view_refused:${answer.reason}');
            },
    );
    final phone = Scaffold(
      appBar: AppBar(
        title: const Text('Bus Times'),
        actions: [
          IconButton(
            tooltip: 'Light or dark',
            icon: const Icon(Icons.brightness_6_outlined),
            onPressed: () => widget.onMode(Theme.of(context).brightness == Brightness.dark ? ThemeMode.light : ThemeMode.dark),
          ),
          if (!wide)
            IconButton(
              tooltip: 'Ad tests',
              icon: const Icon(Icons.science_outlined),
              onPressed: () => showModalBottomSheet<void>(context: context, showDragHandle: true, isScrollControlled: true, builder: (_) => SafeArea(child: tests)),
            ),
        ],
      ),
      body: ListView(
        children: [
          ListTile(
            leading: const Icon(Icons.privacy_tip_outlined),
            title: const Text('Ad privacy'),
            subtitle: Text(_choice == AdChoice.advanced ? 'Advanced' : 'Basic'),
            trailing: TextButton(onPressed: _ask, child: const Text('Change')),
          ),
          const Divider(height: 1),
          for (final (time, route) in _buses) ListTile(leading: Text(time, style: Theme.of(context).textTheme.titleMedium), title: Text(route)),
        ],
      ),
      // Kept apart from the list by a gap, so a scroll does not become a tap.
      bottomNavigationBar: SafeArea(
        child: Padding(
          padding: const EdgeInsets.only(top: 12, bottom: 8),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              AdBanner(
                key: ValueKey(_adNumber),
                client: widget.client,
                app: _app,
                onEvent: _log,
                onOpen: _opened,
                onAd: (ad) => setState(() => _ad = ad),
              ),
            ],
          ),
        ),
      ),
    );
    if (!wide) return phone;
    return Material(
      color: Theme.of(context).colorScheme.surfaceContainerHighest,
      child: Row(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Container(
            width: 375,
            height: 720,
            clipBehavior: Clip.antiAlias,
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(28),
              border: Border.all(color: Theme.of(context).colorScheme.outline, width: 2),
            ),
            child: phone,
          ),
          SizedBox(width: 340, child: tests),
        ],
      ),
    );
  }
}

/// Draft words. JED approves the final ones in phase 5.
class ChoiceQuestion extends StatelessWidget {
  const ChoiceQuestion({super.key});

  @override
  Widget build(BuildContext context) {
    Widget option(AdChoice choice, String title, String text) => Padding(
      padding: const EdgeInsets.only(top: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(text),
          const SizedBox(height: 8),
          OutlinedButton(
            style: OutlinedButton.styleFrom(minimumSize: const Size.fromHeight(48)),
            onPressed: () => Navigator.pop(context, choice),
            child: Text(title),
          ),
        ],
      ),
    );
    return AlertDialog(
      title: const Text('Choose your ad privacy'),
      scrollable: true,
      content: SizedBox(
        width: 320,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const Text('Ads keep this app free. The app works the same with either choice.'),
            option(AdChoice.basic, 'Choose Basic', 'Basic: CRIMFIG sees which ad you saw or tapped, and your internet address to stop cheating.'),
            option(AdChoice.advanced, 'Choose Advanced', 'Advanced: also shares your phone\'s advertising ID with CRIMFIG, so you do not see the same ad too often.'),
            const SizedBox(height: 12),
            const Text('You can change this at any time. If you do not choose, we use Basic.'),
          ],
        ),
      ),
    );
  }
}

class TestPanel extends StatelessWidget {
  const TestPanel({super.key, required this.events, required this.onNew, required this.onCopied, this.onRepeat});
  final List<String> events;
  final VoidCallback onNew, onCopied;
  final VoidCallback? onRepeat;

  @override
  Widget build(BuildContext context) {
    final inSheet = ModalRoute.of(context) is PopupRoute;
    VoidCallback? run(VoidCallback? action) => action == null
        ? null
        : () {
            if (inSheet) Navigator.pop(context);
            action();
          };
    return SingleChildScrollView(
      padding: const EdgeInsets.fromLTRB(24, 8, 24, 24),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('Ad tests', style: Theme.of(context).textTheme.titleLarge),
          const SizedBox(height: 4),
          const Text('A browser preview with made-up data. It does not test a real phone.'),
          const SizedBox(height: 16),
          FilledButton(onPressed: run(onNew), child: const Text('Get a new ad')),
          const SizedBox(height: 8),
          OutlinedButton(onPressed: run(onRepeat), child: const Text('Send the same view again')),
          const SizedBox(height: 8),
          OutlinedButton(onPressed: run(onCopied), child: const Text('Use the code in a copied app')),
          const SizedBox(height: 20),
          Text('What happened', style: Theme.of(context).textTheme.titleMedium),
          const SizedBox(height: 8),
          if (events.isEmpty) const Text('Nothing yet.'),
          Semantics(
            liveRegion: true,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [for (final event in events.take(6)) Padding(padding: const EdgeInsets.only(bottom: 6), child: Text(event))],
            ),
          ),
        ],
      ),
    );
  }
}
