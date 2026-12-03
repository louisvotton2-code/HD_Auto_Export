import type { Locale } from '@/i18n/routing';
import { siteAssetUrl } from '@/shared/config/site-asset';
import companyFilmUrl from './media/hd-auto-company-film.mp4?site-asset';
import companyOpeningUrl from './media/hongding-auto-market.mp4?site-asset';
import companyMobileOpeningUrl from './media/hongding-auto-market-mobile.mp4?site-asset';
import companyCoverUrl from './media/hongding-auto-market.webp?site-asset';
import companyMobileCoverUrl from './media/hongding-auto-market-mobile.webp?site-asset';

import rav4Film from './media/vehicles/rav4.mp4?site-asset';
import rav4Cover from './media/vehicles/rav4.webp?site-asset';
import rav4SmallCover from './media/vehicles/rav4-small.webp?site-asset';
import tankFilm from './media/vehicles/tank.mp4?site-asset';
import tankCover from './media/vehicles/tank.webp?site-asset';
import tankSmallCover from './media/vehicles/tank-small.webp?site-asset';
import hanEvFilm from './media/vehicles/han-ev.mp4?site-asset';
import hanEvCover from './media/vehicles/han-ev.webp?site-asset';
import hanEvSmallCover from './media/vehicles/han-ev-small.webp?site-asset';
import liL9Film from './media/vehicles/l9.mp4?site-asset';
import liL9Cover from './media/vehicles/l9.webp?site-asset';
import liL9SmallCover from './media/vehicles/l9-small.webp?site-asset';
import xiaomiFilm from './media/vehicles/yu7.mp4?site-asset';
import xiaomiCover from './media/vehicles/yu7.webp?site-asset';
import xiaomiSmallCover from './media/vehicles/yu7-small.webp?site-asset';
import zeekrFilm from './media/vehicles/9x.mp4?site-asset';
import zeekrCover from './media/vehicles/9x.webp?site-asset';
import zeekrSmallCover from './media/vehicles/9x-small.webp?site-asset';

type AboutVideoEntry = {
  id: string;
  titles: Readonly<Record<Locale, string>>;
  descriptions?: Readonly<Record<Locale, string>>;
  durationSeconds: number;
  videoUrl: string;
  coverUrl: string;
  coverSmallUrl?: string;
};

export type AboutVideo = Omit<AboutVideoEntry, 'titles' | 'descriptions'> & { title: string; description?: string };

const main: AboutVideoEntry = {
  id: 'company-film',
  titles: { zh: '公司实拍', en: 'Company film', ru: 'Фильм о компании' },
  durationSeconds: 224.667,
  videoUrl: companyFilmUrl,
  coverUrl: companyCoverUrl,
};

// Use complete, approved sales films and a still from each matching vehicle.
const shorts: readonly AboutVideoEntry[] = [
  {
    id: 'rav4', titles: { zh: '丰田 RAV4', en: 'Toyota RAV4', ru: 'Toyota RAV4' },
    durationSeconds: 45.256, videoUrl: rav4Film, coverUrl: rav4Cover, coverSmallUrl: rav4SmallCover,
    descriptions: {
      zh: '从白色 RAV4 的外观，看到驾驶座和中控屏。',
      en: 'See the white RAV4 up close, then take a look at the driver’s seat and centre screen.',
      ru: 'Белый RAV4 снаружи и внутри: водительское место и центральный экран.',
    },
  },
  {
    id: 'tank', titles: { zh: '坦克 300 / 500 / 700', en: 'TANK 300 / 500 / 700', ru: 'TANK 300 / 500 / 700' },
    durationSeconds: 38.289, videoUrl: tankFilm, coverUrl: tankCover, coverSmallUrl: tankSmallCover,
    descriptions: {
      zh: '在展厅里一起看坦克 300、500 和 700。',
      en: 'Explore the TANK 300, 500 and 700 in the showroom.',
      ru: 'Знакомимся с TANK 300, 500 и 700 в выставочном зале.',
    },
  },
  {
    id: 'han-ev', titles: { zh: '比亚迪 汉 EV', en: 'BYD Han EV', ru: 'BYD Han EV' },
    durationSeconds: 32.717, videoUrl: hanEvFilm, coverUrl: hanEvCover, coverSmallUrl: hanEvSmallCover,
    descriptions: {
      zh: '从车身侧面看到前排座舱和中央控制台。',
      en: 'A side view of the Han EV, followed by the front seats and centre console.',
      ru: 'Han EV в профиль, передние сиденья и центральная консоль.',
    },
  },
  {
    id: 'l9', titles: { zh: '理想 L9', en: 'Li Auto L9', ru: 'Li Auto L9' },
    durationSeconds: 43.9, videoUrl: liL9Film, coverUrl: liL9Cover, coverSmallUrl: liL9SmallCover,
    descriptions: {
      zh: '看看前灯、座舱屏幕与红色座椅。',
      en: 'A closer look at the lights, cabin screens and red seats.',
      ru: 'Рассматриваем фары, экраны в салоне и красные сиденья.',
    },
  },
  {
    id: 'yu7', titles: { zh: '小米 YU7', en: 'Xiaomi YU7', ru: 'Xiaomi YU7' },
    durationSeconds: 45.3, videoUrl: xiaomiFilm, coverUrl: xiaomiCover, coverSmallUrl: xiaomiSmallCover,
    descriptions: {
      zh: '看看车身线条、中控屏与车尾。',
      en: 'Explore the body lines, the centre screen and the rear of the YU7.',
      ru: 'Линии кузова, центральный экран и вид сзади.',
    },
  },
  {
    id: '9x', titles: { zh: '极氪 9X', en: 'ZEEKR 9X', ru: 'ZEEKR 9X' },
    durationSeconds: 35.689, videoUrl: zeekrFilm, coverUrl: zeekrCover, coverSmallUrl: zeekrSmallCover,
    descriptions: {
      zh: '近看车门饰件、方向盘与车轮。',
      en: 'A closer look at the door trim, steering wheel and wheels.',
      ru: 'Детали отделки дверей, рулевое колесо и диски крупным планом.',
    },
  },
];

export const companyFilmCover = siteAssetUrl(main.coverUrl);

export function getAboutVideos(locale: Locale) {
  function localize({ titles, descriptions, ...video }: AboutVideoEntry): AboutVideo {
    return {
      ...video,
      title: titles[locale],
      description: descriptions?.[locale],
      videoUrl: siteAssetUrl(video.videoUrl),
      coverUrl: siteAssetUrl(video.coverUrl),
      coverSmallUrl: video.coverSmallUrl && siteAssetUrl(video.coverSmallUrl),
    };
  }
  return {
    main: {
      ...localize(main),
      mobileCoverUrl: siteAssetUrl(companyMobileCoverUrl),
      previewUrl: siteAssetUrl(companyOpeningUrl),
      mobilePreviewUrl: siteAssetUrl(companyMobileOpeningUrl),
    },
    shorts: shorts.map(localize),
  };
}
