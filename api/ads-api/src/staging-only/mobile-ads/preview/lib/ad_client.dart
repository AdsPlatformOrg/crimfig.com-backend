import 'dart:convert';
import 'dart:math';

import 'package:http/http.dart' as http;

/// Identifies the app to CrimFig. These values are public, so they prove nothing on their own.
class AppDetails {
  const AppDetails({required this.slotCode, required this.packageName, required this.signingKeySha256});
  final String slotCode, packageName, signingKeySha256;
}

class TestAd {
  const TestAd({required this.token, required this.label, required this.picture, required this.description, required this.visibleMs, required this.shownPercent});
  final String token, label, description;
  final Uri picture;
  final int visibleMs, shownPercent;
}

class AdAnswer {
  const AdAnswer({this.ad, this.reason});
  final TestAd? ad;
  final String? reason;
}

class ReportAnswer {
  const ReportAnswer({required this.counted, this.reason, this.open});
  final bool counted;
  final String? reason;
  final Uri? open;
}

/// Talks to CrimFig. Any problem gives an empty answer, so it can never break the app around it.
/// It has no way to send an advertising ID, a location or the person's privacy choice.
class AdClient {
  AdClient({required this.server, http.Client? client, String? visitId}) : _http = client ?? http.Client(), visitId = visitId ?? newVisitId();

  static const kitVersion = '0.1.0';
  static const _limit = Duration(seconds: 8);
  final Uri server;
  final http.Client _http;

  /// A random number for one app visit. It is forgotten when the app closes.
  final String visitId;

  static String newVisitId() {
    final random = Random.secure(), bytes = List.generate(16, (_) => random.nextInt(256));
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    final hex = bytes.map((byte) => byte.toRadixString(16).padLeft(2, '0')).join();
    return [hex.substring(0, 8), hex.substring(8, 12), hex.substring(12, 16), hex.substring(16, 20), hex.substring(20)].join('-');
  }

  Future<Map<String, dynamic>?> _post(String path, Map<String, Object> body) async {
    try {
      final response = await _http
          .post(server.resolve('/api/v1/mobile-ads/$path'), headers: {'Content-Type': 'application/json'}, body: jsonEncode(body))
          .timeout(_limit);
      if (response.statusCode != 200) return null;
      return (jsonDecode(response.body) as Map<String, dynamic>)['data'] as Map<String, dynamic>;
    } catch (_) {
      return null;
    }
  }

  Future<AdAnswer> request(AppDetails app) async {
    final data = await _post('ad', {
      'slotCode': app.slotCode,
      'packageName': app.packageName,
      'signingKeySha256': app.signingKeySha256,
      'visitId': visitId,
      'kitVersion': kitVersion,
    });
    try {
      if (data == null) return const AdAnswer(reason: 'no_answer');
      final ad = data['ad'] as Map<String, dynamic>?;
      if (ad == null) return AdAnswer(reason: data['reason'] as String?);
      final rule = ad['viewRule'] as Map<String, dynamic>;
      return AdAnswer(
        ad: TestAd(
          token: ad['token'] as String,
          label: ad['label'] as String,
          picture: server.resolve(ad['picture'] as String),
          description: ad['description'] as String,
          visibleMs: rule['visibleMs'] as int,
          shownPercent: rule['shownPercent'] as int,
        ),
      );
    } catch (_) {
      return const AdAnswer(reason: 'no_answer');
    }
  }

  ReportAnswer _report(Map<String, dynamic>? data) {
    final open = Uri.tryParse('${data?['open'] ?? ''}');
    return ReportAnswer(
      counted: data?['counted'] == true,
      reason: data == null ? 'no_answer' : data['reason'] as String?,
      open: open != null && open.scheme == 'https' ? open : null,
    );
  }

  Future<ReportAnswer> view(TestAd ad, {required int visibleMs, required int shownPercent}) async =>
      _report(await _post('view', {'token': ad.token, 'visitId': visitId, 'visibleMs': visibleMs, 'shownPercent': shownPercent}));

  Future<ReportAnswer> tap(TestAd ad) async => _report(await _post('tap', {'token': ad.token, 'visitId': visitId}));
}
