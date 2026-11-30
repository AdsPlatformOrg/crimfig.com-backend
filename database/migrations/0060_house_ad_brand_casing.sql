UPDATE ads_house_creatives
SET title = CASE title
      WHEN 'Advertise with CrimFig (Hero Image)' THEN 'Advertise with Crimfig (Hero Image)'
      WHEN 'Advertise with CrimFig (Text Fallback)' THEN 'Advertise with Crimfig (Text Fallback)'
      ELSE title
    END,
    headline = CASE headline
      WHEN 'Advertise with CrimFig' THEN 'Advertise with Crimfig'
      ELSE headline
    END
WHERE id IN ('00000000-0000-4000-8000-00000000cf02', '00000000-0000-4000-8000-00000000cf04')
  AND (
    title IN ('Advertise with CrimFig (Hero Image)', 'Advertise with CrimFig (Text Fallback)')
    OR headline = 'Advertise with CrimFig'
  );
