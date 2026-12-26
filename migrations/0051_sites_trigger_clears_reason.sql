-- #434 レビュー対応: sites 挿入で published へ遷移する際、理由を消す。
-- 0034 の sites_progress_ai は ON CONFLICT で state='published' にするだけで
-- reason_code/reason_text に触れず、理由を持ったままの行（判定を通らずに
-- 掲載データが入った行など）が掲載済みとして古い理由を残しうる。
-- トリガを同内容で作り直し、衝突更新で理由も NULL に戻す。
DROP TRIGGER IF EXISTS sites_progress_ai;
CREATE TRIGGER sites_progress_ai AFTER INSERT ON sites BEGIN
  UPDATE sites SET progress_key=(SELECT identity_key FROM progress_identity_urls WHERE entity='site' AND id=NEW.id) WHERE id=NEW.id;
  INSERT INTO url_progress(identity_key,url,source,state,discovered_at,updated_at)
  SELECT progress_key,url,'discovered','published',COALESCE(registered_at,datetime('now')),COALESCE(registered_at,datetime('now'))
  FROM sites WHERE id=NEW.id
  ON CONFLICT(identity_key) DO UPDATE SET state='published',reason_code=NULL,reason_text=NULL,updated_at=excluded.updated_at;
END;
