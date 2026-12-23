String _s(dynamic v, [String fallback = '']) => v is String ? v : fallback;
DateTime? _t(dynamic v) {
  if (v is! String || v.isEmpty) return null;
  return DateTime.tryParse(v)?.toLocal();
}

class RagNotebook {
  final String id;
  final String name;
  final String icon;
  final String description;
  final String visibility;

  const RagNotebook({
    required this.id,
    required this.name,
    this.icon = '',
    this.description = '',
    this.visibility = '',
  });

  factory RagNotebook.fromJson(Map<String, dynamic> json) => RagNotebook(
    id: _s(json['id']),
    name: _s(json['name'], '未命名笔记本'),
    icon: _s(json['icon']),
    description: _s(json['description']),
    visibility: _s(json['visibility']),
  );
}

class RagNoteSummary {
  final String id;
  final String title;
  final String notebookId;
  final String icon;
  final DateTime? updatedAt;
  final DateTime? createdAt;

  const RagNoteSummary({
    required this.id,
    required this.title,
    this.notebookId = '',
    this.icon = '',
    this.updatedAt,
    this.createdAt,
  });

  factory RagNoteSummary.fromJson(Map<String, dynamic> json) => RagNoteSummary(
    id: _s(json['id']),
    title: _s(json['title'], '无标题'),
    notebookId: _s(json['notebook_id']),
    icon: _s(json['icon']),
    updatedAt: _t(json['updated_at']),
    createdAt: _t(json['created_at']),
  );
}

class RagNote {
  final String id;
  final String title;
  final String content;
  final String notebookId;
  final String icon;
  final DateTime? updatedAt;
  final DateTime? createdAt;

  const RagNote({
    required this.id,
    required this.title,
    required this.content,
    this.notebookId = '',
    this.icon = '',
    this.updatedAt,
    this.createdAt,
  });

  factory RagNote.fromJson(Map<String, dynamic> json) => RagNote(
    id: _s(json['id']),
    title: _s(json['title'], '无标题'),
    content: _s(json['content']),
    notebookId: _s(json['notebook_id']),
    icon: _s(json['icon']),
    updatedAt: _t(json['updated_at']),
    createdAt: _t(json['created_at']),
  );
}

class RagSearchHit {
  final String id;
  final String title;
  final String content;
  final double score;
  final String source;

  const RagSearchHit({
    required this.id,
    required this.title,
    required this.content,
    required this.score,
    required this.source,
  });

  factory RagSearchHit.fromJson(Map<String, dynamic> json) => RagSearchHit(
    id: _s(json['id']),
    title: _s(json['title'], '无标题'),
    content: _s(json['content']),
    score: json['score'] is num ? (json['score'] as num).toDouble() : 0,
    source: _s(json['source']),
  );
}
