'use client';
import { useFeedback } from "@/components/feedback";
import { useLocale, useTranslations } from "next-intl";


import React, { useState, useMemo, useEffect, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from '@/components/ui-loader/navigation-link';
import { useNavigationRouter as useRouter } from '@/components/ui-loader/use-navigation-router';
import { ProductCard } from '@/components/product-card';
import { CategoryIcon } from '@/components/category-icon';
import { StyledSelect } from '@/components/styled-select';
import { catalogApi, getErrorMessage, request, type CategoryItem, type ProductItem, type StoreItem } from '@/lib/api';
import { getBrowserLocale } from '@/lib/i18n/locale';
import { matchesBilingualSearch, pickLocalized, type LocalizedText } from '@/lib/bilingual';
import {
  Search,
  X,
  Flame,
  ArrowUpDown,
  UtensilsCrossed,
  Sparkles,
  ChevronLeft,
  ChevronRight,
  Store,
} from 'lucide-react';

function MenuContent() {
  const t = useTranslations();
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialCategory = Number(searchParams.get('cat')) || 0;
  const storeIdParam = searchParams.get('storeId');
  const parsedStoreId = Number(storeIdParam);
  const storeId = Number.isSafeInteger(parsedStoreId) && parsedStoreId > 0
    ? parsedStoreId
    : undefined;
  const hasInvalidStoreId = storeIdParam !== null && storeId === undefined;

  const [products, setProducts] = useState<ProductItem[]>([]);
  const [currentStore, setCurrentStore] = useState<StoreItem | null>(null);
  const [openStores, setOpenStores] = useState<StoreItem[]>([]);
  const [categories, setCategories] = useState<{ id: number; name: string; nameI18n?: LocalizedText | null; messageKey?: string }[]>([
    { id: 0, name: 'All', messageKey: 'menu.categories.all' },
  ]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  useFeedback(loadError);
  const [selectedCategory, setSelectedCategory] = useState<number>(initialCategory);
  const [searchTerm, setSearchTerm] = useState('');
  const [spicyFilter, setSpicyFilter] = useState<'ALL' | '0' | '1' | '2'>('ALL');
  const [sortOption, setSortOption] = useState<'DEFAULT' | 'PRICE_ASC' | 'PRICE_DESC'>('DEFAULT');
  const [currentPage, setCurrentPage] = useState<number>(1);
  const ITEMS_PER_PAGE = 12;

  useEffect(() => {
    let active = true;
    const reqLocale = getBrowserLocale();
    request<StoreItem[]>(`/api/stores?activeOnly=true&lang=${encodeURIComponent(reqLocale)}`)
      .then((data) => {
        if (!active || !Array.isArray(data)) return;
        const available = data
          .filter((s) => s.status === 'OPEN')
          .sort((a, b) => Number(b.isOpenNow !== false) - Number(a.isOpenNow !== false));
        setOpenStores(available);
      })
      .catch(() => {
        if (active) setOpenStores([]);
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    const reqLocale = getBrowserLocale();
    const fetchCatalog = async () => {
      setLoading(true);
      setLoadError(null);
      setProducts([]);
      setCurrentStore(null);
      if (hasInvalidStoreId) {
        setCategories([{ id: 0, name: 'All', messageKey: 'menu.categories.all' }]);
        setLoading(false);
        return;
      }

      try {
        const [liveProds, liveCats, storeDetail] = await Promise.all([
          catalogApi.getProducts({ storeId, activeOnly: true, lang: reqLocale }),
          catalogApi.getCategories(true, reqLocale),
          storeId ? catalogApi.getStoreById(storeId, reqLocale).catch(() => null) : Promise.resolve(null),
        ]);
        if (active) {
          setProducts(liveProds);
          setCurrentStore(storeDetail);
          setCategories([
            { id: 0, name: 'All', messageKey: 'menu.categories.all' },
            ...liveCats.map((c: CategoryItem) => ({ id: c.id, name: c.name, nameI18n: c.nameI18n })),
          ]);
        }
      } catch (err) {
        if (active) setLoadError(getErrorMessage(err));
      } finally {
        if (active) setLoading(false);
      }
    };
    fetchCatalog();
    return () => { active = false; };
  }, [storeId, hasInvalidStoreId]);

  // Reset to page 1 on filter changes
  useEffect(() => {
    setCurrentPage(1);
  }, [selectedCategory, searchTerm, spicyFilter, sortOption, storeId]);

  // Filter & Sort Logic
  const filteredProducts = useMemo(() => {
    return products
      .filter((p) => {
        // Category Filter
        const selectedCat = categories.find((category) => category.id === selectedCategory);
        const isComboCategory = (names: (string | undefined | null)[]) =>
          names.some((n) => {
            const normalized = n?.trim().toLocaleLowerCase();
            return normalized === 'combo' || normalized === 'combos';
          });
        const isSelectedComboCategory = Boolean(
          selectedCat &&
            isComboCategory([selectedCat.nameI18n?.vi, selectedCat.nameI18n?.en, selectedCat.name])
        );
        const isComboItem =
          p.comboItems !== undefined ||
          p.slug?.startsWith('combo-') ||
          isComboCategory([p.categoryNameI18n?.vi, p.categoryNameI18n?.en, p.categoryName, p.category]);
        const matchCat =
          selectedCategory === 0 ||
          p.categoryId === selectedCategory ||
          (isSelectedComboCategory && isComboItem);
        // Search Term (matches both vi and en fields + diacritic-insensitive)
        const matchSearch = matchesBilingualSearch(
          searchTerm,
          p.nameI18n,
          p.name,
          p.descriptionI18n,
          p.description,
          p.categoryNameI18n,
          p.categoryName ?? p.category,
        );
        // Spicy Filter
        const matchSpicy =
          spicyFilter === 'ALL' || p.spicyLevel?.toString() === spicyFilter;

        return matchCat && matchSearch && matchSpicy;
      })
      .sort((a, b) => {
        if (sortOption === 'PRICE_ASC') return (a.basePrice || a.price) - (b.basePrice || b.price);
        if (sortOption === 'PRICE_DESC') return (b.basePrice || b.price) - (a.basePrice || a.price);
        return 0;
      });
  }, [products, categories, selectedCategory, searchTerm, spicyFilter, sortOption]);

  const totalPages = Math.ceil(filteredProducts.length / ITEMS_PER_PAGE);
  const paginatedProducts = useMemo(() => {
    const startIndex = (currentPage - 1) * ITEMS_PER_PAGE;
    return filteredProducts.slice(startIndex, startIndex + ITEMS_PER_PAGE);
  }, [filteredProducts, currentPage]);

  const handleResetFilters = () => {
    setSelectedCategory(0);
    setSearchTerm('');
    setSpicyFilter('ALL');
    setSortOption('DEFAULT');
    setCurrentPage(1);
  };

  const handleStoreChange = (nextValue: string) => {
    const params = new URLSearchParams(searchParams.toString());
    if (nextValue === 'ALL') {
      params.delete('storeId');
    } else {
      params.set('storeId', nextValue);
    }
    const qs = params.toString();
    router.replace(qs ? `/menu?${qs}` : '/menu', { scroll: false });
  };

  const storeOptions = useMemo(() => {
    const options = [
      { value: 'ALL', label: t("menu.storeFilter.all") },
      ...openStores.map((s) => {
        const sName = pickLocalized(s.nameI18n, s.name, locale);
        return {
          value: String(s.id),
          label: s.isOpenNow === false
            ? `${sName} (${t("menu.storeFilter.outsideHoursShort")})`
            : sName,
        };
      }),
    ];
    if (storeId && currentStore && !openStores.some((s) => s.id === currentStore.id)) {
      options.push({
        value: String(currentStore.id),
        label: pickLocalized(currentStore.nameI18n, currentStore.name, locale),
      });
    }
    return options;
  }, [openStores, storeId, currentStore, t, locale]);

  const errorMessage = hasInvalidStoreId ? t("menu.errors.invalidStoreId") : loadError;

  return (
    <div style={{ maxWidth: 1240, margin: '0 auto', padding: '0 24px 80px' }}>
      {/* Page Title & Slogan */}
      <div style={{ padding: '32px 0 24px', textAlign: 'center' }}>
        <span className="eyebrow">
          <Sparkles size={16} className="inline mr-1 text-[#C9A227]" />
          {t("menu.eyebrow")}
        </span>
        <h1
          style={{
            fontFamily: 'Baloo 2, sans-serif',
            fontSize: 'clamp(36px, 4.5vw, 56px)',
            fontWeight: 700,
            color: '#16100D',
            margin: '6px 0 12px',
            letterSpacing: '-0.03em',
          }}
        >
          {t("menu.title")}{" "}</h1>
        <p
          style={{
            fontFamily: 'Quicksand, sans-serif',
            color: '#6B6259',
            fontSize: 16,
            maxWidth: 580,
            margin: '0 auto',
            lineHeight: 1.6,
          }}
        >
          {t("menu.description")}{" "}</p>

        {storeId && (
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 10,
              marginTop: 16,
              padding: '8px 18px',
              backgroundColor: '#FFFAF3',
              border: '1px solid #E8E2D9',
              borderRadius: 999,
              fontSize: 13,
              fontWeight: 600,
              color: '#16100D',
              boxShadow: '0 2px 8px rgba(0,0,0,0.04)',
              flexWrap: 'wrap',
              justifyContent: 'center',
            }}
          >
            <span>
              {currentStore ? `📍 ${pickLocalized(currentStore.nameI18n, currentStore.name, locale)}` : `${t("menu.storePrefix")}${storeId}`}
            </span>
            {currentStore && (
              currentStore.status === 'OPEN' ? (
                currentStore.isOpenNow !== false ? (
                  <span
                    style={{
                      padding: '3px 12px',
                      borderRadius: 999,
                      fontSize: 12,
                      fontWeight: 700,
                      backgroundColor: '#EAF6EE',
                      color: '#1E7A46',
                      border: '1px solid #A7F3D0',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {t("menu.storeStatus.openNow")}
                  </span>
                ) : (
                  <span
                    style={{
                      padding: '3px 12px',
                      borderRadius: 999,
                      fontSize: 12,
                      fontWeight: 700,
                      backgroundColor: '#FEF3C7',
                      color: '#92400E',
                      border: '1px solid #FDE68A',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {t("menu.storeStatus.outsideHours", { openTime: currentStore.openTime })}
                  </span>
                )
              ) : (
                <span
                  style={{
                    padding: '3px 12px',
                    borderRadius: 999,
                    fontSize: 12,
                    fontWeight: 700,
                    backgroundColor: '#FEE2E2',
                    color: '#DC2626',
                    border: '1px solid #FECACA',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {currentStore.status === 'CLOSED_TEMP'
                    ? t("menu.storeStatus.closedTemp")
                    : t("menu.storeStatus.closed")}
                </span>
              )
            )}
            <button
              type="button"
              onClick={() => handleStoreChange('ALL')}
              aria-label={t("menu.storeFilter.clear")}
              title={t("menu.storeFilter.clear")}
              style={{
                background: 'none',
                border: 'none',
                cursor: 'pointer',
                color: '#6B6259',
                display: 'inline-flex',
                alignItems: 'center',
                padding: 2,
              }}
            >
              <X size={14} />
            </button>
          </div>
        )}
      </div>

      {/* Toolbar: Search & Smart Filters */}
      <div
        style={{
          background: '#FFFAF3',
          border: '1px solid #E8E2D9',
          borderRadius: 24,
          padding: '20px 24px',
          boxShadow: '0 8px 30px rgba(22, 16, 13, 0.04)',
          marginBottom: 36,
          display: 'flex',
          flexDirection: 'column',
          gap: 18,
        }}
      >
        {/* Top bar: Search Input & Sort dropdown */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 16,
          }}
        >
          {/* Search Box */}
          <div
            style={{
              position: 'relative',
              flex: '1 1 300px',
              maxWidth: 480,
            }}
          >
            <Search
              size={18}
              style={{
                position: 'absolute',
                left: 16,
                top: '50%',
                transform: 'translateY(-50%)',
                color: '#6B6259',
              }}
            />
            <input
              type="text"
              placeholder={t("menu.search.placeholder")}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              style={{
                width: '100%',
                height: 46,
                padding: '0 44px 0 44px',
                borderRadius: 999,
                border: '1px solid #E8E2D9',
                backgroundColor: '#FFFFFF',
                fontSize: 14,
                color: '#16100D',
                outline: 'none',
              }}
            />
            {searchTerm && (
              <button
                onClick={() => setSearchTerm('')}
                style={{
                  position: 'absolute',
                  right: 14,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  color: '#6B6259',
                  padding: 4,
                }}
                aria-label={t("menu.search.clear")}
              >
                <X size={16} />
              </button>
            )}
          </div>

          {/* Store filter, Spicy filter & Sort */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, color: '#6B6259' }}>
              <Store size={16} className="text-[#8F1216]" />
              <span>{t("menu.storeFilter.label")}</span>
              <StyledSelect
                value={storeId ? String(storeId) : 'ALL'}
                onChange={handleStoreChange}
                ariaLabel={t("menu.storeFilter.accessibleLabel")}
                options={storeOptions}
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, color: '#6B6259' }}>
              <Flame size={16} className="text-[#8F1216]" />
              <span>{t("menu.spice.label")}</span>
              <StyledSelect
                value={spicyFilter}
                onChange={(v) => setSpicyFilter(v as any)}
                ariaLabel={t("menu.spice.filter")}
                options={[
                  { value: 'ALL', label: t("menu.spice.all") },
                  { value: '0', label: t("menu.spice.none") },
                  { value: '1', label: t("menu.spice.standard") },
                  { value: '2', label: t("menu.spice.hot") },
                ]}
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, color: '#6B6259' }}>
              <ArrowUpDown size={16} className="text-[#8F1216]" />
              <span>{t("menu.sort.label")}</span>
              <StyledSelect
                value={sortOption}
                onChange={(v) => setSortOption(v as any)}
                ariaLabel={t("menu.sort.accessibleLabel")}
                options={[
                  { value: 'DEFAULT', label: t("menu.sort.default") },
                  { value: 'PRICE_ASC', label: t("menu.sort.priceAscending") },
                  { value: 'PRICE_DESC', label: t("menu.sort.priceDescending") },
                ]}
              />
            </div>
          </div>
        </div>

        {/* Category Pills Navigation */}
        <div
          style={{
            display: 'flex',
            gap: 10,
            overflowX: 'auto',
            paddingBottom: 4,
            scrollbarWidth: 'none',
          }}
        >
          {categories.map((cat) => {
            const isActive = selectedCategory === cat.id;
            return (
              <button
                key={cat.id}
                onClick={() => setSelectedCategory(cat.id)}
                style={{
                  padding: '9px 20px',
                  borderRadius: 999,
                  border: `1px solid ${isActive ? '#8F1216' : '#E8E2D9'}`,
                  backgroundColor: isActive ? '#8F1216' : '#FFFFFF',
                  color: isActive ? '#FFFFFF' : '#16100D',
                  fontFamily: 'Baloo 2, sans-serif',
                  fontWeight: 600,
                  fontSize: 14,
                  cursor: 'pointer',
                  transition: 'all 0.2s',
                  whiteSpace: 'nowrap',
                  boxShadow: isActive ? '0 4px 14px rgba(143, 18, 22, 0.25)' : 'none',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <CategoryIcon id={cat.id} name={cat.messageKey ? 'all' : pickLocalized(cat.nameI18n, cat.name, locale)} size={18} active={isActive} />
                <span>{cat.messageKey ? t(cat.messageKey) : pickLocalized(cat.nameI18n, cat.name, locale)}</span>
              </button>
            );
          })}
        </div>
      </div>

      {errorMessage && (
        <p role="alert" style={{ color: '#B42318', textAlign: 'center' }}>
          {errorMessage}
        </p>
      )}
      {loading ? (
        <p aria-live="polite" style={{ textAlign: 'center' }}>{t("menu.loading")}</p>
      ) : errorMessage ? null : filteredProducts.length > 0 ? (
        <div>
          <div style={{ marginBottom: 16, fontSize: 13, color: '#6B6259', fontWeight: 600 }}>
            {t("menu.results.prefix")}{" "}<strong>{filteredProducts.length}</strong> {" "}{t("menu.results.suffix")}
            {totalPages > 1 && (
              <span style={{ marginLeft: 8, color: '#C9A227', fontWeight: 700 }}>
                {t("menu.pagination.pageIndicator", { current: currentPage, total: totalPages })}
              </span>
            )}
          </div>
          <div className="product-grid">
            {paginatedProducts.map((product) => (
              <ProductCard key={product.slug} product={product} storeId={storeId} />
            ))}
          </div>

          {/* Pagination Controls */}
          {totalPages > 1 && (
            <div
              style={{
                marginTop: 48,
                display: 'flex',
                justifyContent: 'center',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <button
                onClick={() => {
                  setCurrentPage((p) => Math.max(1, p - 1));
                  window.scrollTo({ top: 300, behavior: 'smooth' });
                }}
                disabled={currentPage === 1}
                aria-label={t("menu.pagination.prevAria")}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '8px 16px',
                  borderRadius: 999,
                  border: '1px solid #E8E2D9',
                  backgroundColor: currentPage === 1 ? '#F5EDE0' : '#FFFFFF',
                  color: currentPage === 1 ? '#A8A29E' : '#16100D',
                  fontFamily: 'Quicksand, sans-serif',
                  fontWeight: 700,
                  fontSize: 14,
                  cursor: currentPage === 1 ? 'not-allowed' : 'pointer',
                  transition: 'all 0.2s',
                  minHeight: 40,
                }}
              >
                <ChevronLeft size={16} />
                <span>{t("menu.pagination.prev")}</span>
              </button>

              {Array.from({ length: totalPages }, (_, idx) => idx + 1).map((pageNum) => {
                const isActive = pageNum === currentPage;
                if (
                  totalPages > 7 &&
                  pageNum !== 1 &&
                  pageNum !== totalPages &&
                  Math.abs(pageNum - currentPage) > 1
                ) {
                  if (pageNum === 2 || pageNum === totalPages - 1) {
                    return (
                      <span key={pageNum} style={{ padding: '0 4px', color: '#6B6259' }}>
                        ...
                      </span>
                    );
                  }
                  return null;
                }

                return (
                  <button
                    key={pageNum}
                    onClick={() => {
                      setCurrentPage(pageNum);
                      window.scrollTo({ top: 300, behavior: 'smooth' });
                    }}
                    aria-current={isActive ? 'page' : undefined}
                    style={{
                      width: 40,
                      height: 40,
                      borderRadius: '50%',
                      border: `1px solid ${isActive ? '#8F1216' : '#E8E2D9'}`,
                      backgroundColor: isActive ? '#8F1216' : '#FFFFFF',
                      color: isActive ? '#FFFFFF' : '#16100D',
                      fontFamily: 'Baloo 2, sans-serif',
                      fontWeight: 700,
                      fontSize: 14,
                      cursor: 'pointer',
                      transition: 'all 0.2s',
                      boxShadow: isActive ? '0 4px 14px rgba(143, 18, 22, 0.25)' : 'none',
                    }}
                  >
                    {pageNum}
                  </button>
                );
              })}

              <button
                onClick={() => {
                  setCurrentPage((p) => Math.min(totalPages, p + 1));
                  window.scrollTo({ top: 300, behavior: 'smooth' });
                }}
                disabled={currentPage === totalPages}
                aria-label={t("menu.pagination.nextAria")}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '8px 16px',
                  borderRadius: 999,
                  border: '1px solid #E8E2D9',
                  backgroundColor: currentPage === totalPages ? '#F5EDE0' : '#FFFFFF',
                  color: currentPage === totalPages ? '#A8A29E' : '#16100D',
                  fontFamily: 'Quicksand, sans-serif',
                  fontWeight: 700,
                  fontSize: 14,
                  cursor: currentPage === totalPages ? 'not-allowed' : 'pointer',
                  transition: 'all 0.2s',
                  minHeight: 40,
                }}
              >
                <span>{t("menu.pagination.next")}</span>
                <ChevronRight size={16} />
              </button>
            </div>
          )}
        </div>
      ) : (
        /* Empty State */
        <div
          style={{
            textAlign: 'center',
            padding: '72px 24px',
            background: '#FFFAF3',
            border: '1px solid #E8E2D9',
            borderRadius: 24,
            marginTop: 20,
          }}
        >
          <div
            style={{
              width: 72,
              height: 72,
              borderRadius: '50%',
              backgroundColor: '#F5EDE0',
              display: 'grid',
              placeItems: 'center',
              margin: '0 auto 16px',
              color: '#8F1216',
            }}
          >
            <UtensilsCrossed size={36} />
          </div>
          <h3
            style={{
              fontFamily: 'Baloo 2, sans-serif',
              fontWeight: 700,
              fontSize: 22,
              color: '#16100D',
              margin: '0 0 8px',
            }}
          >
            {t("menu.empty.title")}{" "}</h3>
          <p
            style={{
              fontFamily: 'Quicksand, sans-serif',
              color: '#6B6259',
              fontSize: 15,
              maxWidth: 420,
              margin: '0 auto 24px',
              lineHeight: 1.6,
            }}
          >
            {t("menu.empty.description")}{" "}</p>
          <button
            onClick={handleResetFilters}
            className="btn-primary"
            style={{ border: 'none', cursor: 'pointer' }}
          >
            {t("menu.empty.reset")}{" "}</button>
        </div>
      )}
    </div>
  );
}

export default function MenuPage() {
  return (
    <>
            <main>
        <Suspense
          fallback={
            <div style={{ maxWidth: 1240, margin: '60px auto', padding: '0 24px', textAlign: 'center' }}>
              <div
                className="skeleton-shimmer"
                style={{ height: 280, borderRadius: 24, marginBottom: 30 }}
              />
              <div className="product-grid">
                {[1, 2, 3, 4, 5, 6].map((i) => (
                  <div
                    key={i}
                    className="skeleton-shimmer"
                    style={{ height: 380, borderRadius: 24 }}
                  />
                ))}
              </div>
            </div>
          }
        >
          <MenuContent />
        </Suspense>
      </main>
          </>
  );
}
