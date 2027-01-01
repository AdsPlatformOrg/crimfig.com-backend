import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:mobile_ads_preview/ad_banner.dart';
import 'package:mobile_ads_preview/ad_client.dart';
import 'package:mobile_ads_preview/main.dart';

http.Response ok(Object data) => http.Response(jsonEncode({'status': 'success', 'data': data}), 200);
final server = Uri.parse('http://localhost:1/');

void main() {
  test('a view needs one second without a break, uncovered and half shown', () {
    ViewTimer timer() => ViewTimer(visibleMs: 1000, shownPercent: 50);
    final plain = timer();
    expect([for (var i = 0; i < 5; i++) plain.add(200, percent: 50, uncovered: true)], [false, false, false, false, true]);
    for (final (percent, uncovered) in [(49, true), (100, false)]) {
      final broken = timer()..add(900, percent: 100, uncovered: true);
      expect(broken.add(900, percent: percent, uncovered: uncovered), isFalse);
      expect(broken.add(900, percent: 100, uncovered: true), isFalse);
      expect(broken.add(100, percent: 100, uncovered: true), isTrue);
    }
  });

  test('the request holds only the five basic details', () async {
    late Map<String, dynamic> sent;
    final client = AdClient(server: server, client: MockClient((request) async {
      sent = jsonDecode(request.body) as Map<String, dynamic>;
      return ok({'ad': null, 'reason': 'paused'});
    }));
    expect((await client.request(realApp)).reason, 'paused');
    expect(sent.keys.toSet(), {'slotCode', 'packageName', 'signingKeySha256', 'visitId', 'kitVersion'});
    expect(sent['visitId'], matches(RegExp(r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')));
  });

  test('bad answers never throw', () async {
    final answers = <Future<http.Response> Function()>[
      () async => throw Exception('offline'), () async => http.Response('broken', 500), () async => http.Response('not json', 200),
      () async => ok([]), () async => ok({'ad': {'token': 1}}), () async => ok({'ad': 'x'}),
    ];
    final ad = TestAd(token: 't', label: '', picture: server, description: '', visibleMs: 1, shownPercent: 1);
    for (final answer in answers) {
      final client = AdClient(server: server, client: MockClient((_) => answer()));
      expect((await client.request(realApp)).ad, isNull);
      expect((await client.view(ad, visibleMs: 1, shownPercent: 1)).counted, isFalse);
      expect((await client.tap(ad)).open, isNull);
    }
  });

  test('only https pages open', () async {
    for (final (page, opens) in [('https://crimfig.com', true), ('http://crimfig.com', false), ('javascript:alert(1)', false), ('intent://x', false)]) {
      final client = AdClient(server: server, client: MockClient((_) async => ok({'counted': true, 'reason': null, 'open': page})));
      final ad = TestAd(token: 't', label: '', picture: server, description: '', visibleMs: 1, shownPercent: 1);
      expect((await client.tap(ad)).open != null, opens, reason: page);
    }
  });

  for (final width in [320.0, 375.0, 1280.0]) {
    testWidgets('asks for the choice, and no answer means Basic, at $width', (tester) async {
      tester.view
        ..physicalSize = Size(width, 800)
        ..devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(BusTimesApp(client: AdClient(server: server, client: MockClient((_) async => http.Response('', 500)))));
      await tester.pumpAndSettle();
      final basic = find.widgetWithText(OutlinedButton, 'Choose Basic'), advanced = find.widgetWithText(OutlinedButton, 'Choose Advanced');
      expect(tester.getSize(basic), tester.getSize(advanced));
      await tester.tapAt(const Offset(2, 2));
      await tester.pumpAndSettle();
      expect(find.text('Basic'), findsOneWidget);
      await tester.tap(find.text('Change'));
      await tester.pumpAndSettle();
      await tester.ensureVisible(advanced);
      await tester.tap(advanced);
      await tester.pumpAndSettle();
      expect(find.text('Advanced'), findsOneWidget);
      expect(tester.getSize(find.byType(AdBanner)), const Size(320, 50));
      expect(tester.takeException(), isNull);
    });
  }
}
